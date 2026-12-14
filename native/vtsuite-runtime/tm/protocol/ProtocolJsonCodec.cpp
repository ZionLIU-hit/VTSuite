#include "ProtocolJsonCodec.h"
#include "Float32Padding.h"
#include "LegacyConversion.h"
#include "TelemetryProtocolModel.h"
#include "ProtocolDatagramFraming.h"
#include "ProtocolCondition.h"

#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSaveFile>
#include <QHash>
#include <QRegularExpression>
#include <QSet>

#include <algorithm>
#include <limits>

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) {
        *error = QStringLiteral("协议加载失败：") + message;
    }
    return false;
}

QString sourceNamespace(const QString& channel, const QString& sourceId)
{
    const QString normalizedChannel = channel.trimmed().toLower();
    if (normalizedChannel == QStringLiteral("onboard")
        || normalizedChannel == QStringLiteral("dynamics"))
        return normalizedChannel;
    QString result = sourceId.trimmed().toLower();
    result.replace(QRegularExpression(QStringLiteral("[^a-z0-9_]+")),
                   QStringLiteral("_"));
    return result.isEmpty() ? QStringLiteral("source") : result;
}

QString stableProtocolIdentity(const QJsonObject& protocol)
{
    const QString protocolId = protocol.value(QStringLiteral("protocolId")).toString().trimmed();
    return protocolId.isEmpty()
        ? protocol.value(QStringLiteral("protocolName")).toString().trimmed()
        : protocolId;
}

QJsonObject packetDefinitionForComparison(QJsonObject packet)
{
    packet.remove(QStringLiteral("protocolSetSourceIds"));
    if (!packet.contains(QStringLiteral("byte_order")))
        packet.insert(QStringLiteral("byte_order"), QStringLiteral("inherit"));
    return packet;
}

QJsonObject formalTelemetryObject(QJsonObject item)
{
    for (const QString& key : {QStringLiteral("sourceDocument"),
             QStringLiteral("sourceOrder"), QStringLiteral("sourceTableIndex"),
             QStringLiteral("sourceRowIndex")})
        item.remove(key);
    return item;
}

QString dotQualifiedId(const QString& nameSpace, const QString& id)
{
    QString safeId = id;
    safeId.replace(QRegularExpression(QStringLiteral("[^\\p{L}\\p{N}_.]+")),
                   QStringLiteral("_"));
    return nameSpace + QLatin1Char('.') + safeId;
}

QJsonObject runtimeSemanticIdentity(const TelemetryDefinition& definition)
{
    TelemetryDefinition identityDefinition = definition;
    identityDefinition.packetBindings.clear();
    const QJsonObject root = ProtocolJsonCodec::toJsonObject(
        QVector<TelemetryDefinition>{identityDefinition});
    QJsonObject item = root.value(QStringLiteral("telemetry")).toArray()
        .at(0).toObject();
    const QString conditionRef = item.value(QStringLiteral("conditionRef")).toString();
    if (!conditionRef.isEmpty()) {
        const QJsonObject condition = root.value(QStringLiteral("conditionDefinitions"))
            .toObject().value(conditionRef).toObject();
        item.remove(QStringLiteral("conditionRef"));
        item.insert(QStringLiteral("decodeCondition"), condition);
    }
    item.remove(QStringLiteral("id"));
    item.remove(QStringLiteral("name"));
    item.remove(QStringLiteral("description"));
    item.remove(QStringLiteral("notes"));
    item.remove(QStringLiteral("aliases"));
    item.remove(QStringLiteral("sourceOrder"));
    item.remove(QStringLiteral("sourceDocument"));
    item.remove(QStringLiteral("sourceTableIndex"));
    item.remove(QStringLiteral("sourceRowIndex"));
    item.remove(QStringLiteral("sourceSymbol"));
    item.remove(QStringLiteral("sourceIds"));
    item.remove(QStringLiteral("subsystem"));
    item.remove(QStringLiteral("originalId"));
    item.remove(QStringLiteral("packetBindings"));
    return item;
}

QString semanticDifferenceSummary(const QJsonObject& left, const QJsonObject& right)
{
    QSet<QString> keys;
    for (auto it = left.begin(); it != left.end(); ++it) keys.insert(it.key());
    for (auto it = right.begin(); it != right.end(); ++it) keys.insert(it.key());
    QStringList differences;
    QStringList ordered = keys.values();
    ordered.sort(Qt::CaseInsensitive);
    for (const QString& key : ordered) {
        if (left.value(key) == right.value(key)) continue;
        differences.append(key);
        if (differences.size() == 6) break;
    }
    return differences.isEmpty() ? QStringLiteral("运行字段不同")
        : differences.join(QStringLiteral("、"));
}

void appendUnique(QJsonArray* array, const QString& value)
{
    if (!array || value.trimmed().isEmpty()) return;
    for (const QJsonValue& current : std::as_const(*array))
        if (current.toString() == value) return;
    array->append(value);
}

QString remapFormulaReferences(const QString& expression,
                               const QHash<QString, QString>& ids)
{
    if (expression.isEmpty() || ids.isEmpty()) return expression;
    QStringList originalIds = ids.keys();
    std::sort(originalIds.begin(), originalIds.end(),
        [](const QString& left, const QString& right) { return left.size() > right.size(); });
    QStringList alternatives;
    alternatives.reserve(originalIds.size());
    for (const QString& id : originalIds)
        alternatives.append(QRegularExpression::escape(id));
    const QString boundary = QStringLiteral("[\\p{L}\\p{N}_.]");
    const QRegularExpression tokens(QStringLiteral("(?<!%1)(?:%2)(?!%1)")
        .arg(boundary, alternatives.join(QLatin1Char('|'))));
    QString remapped;
    remapped.reserve(expression.size());
    qsizetype position = 0;
    auto matches = tokens.globalMatch(expression);
    while (matches.hasNext()) {
        const auto match = matches.next();
        remapped.append(expression.mid(position, match.capturedStart() - position));
        remapped.append(ids.value(match.captured()));
        position = match.capturedEnd();
    }
    remapped.append(expression.mid(position));
    return remapped;
}

QString sourceRuntimeId(const QString& sourceId, const QString& id)
{
    const QByteArray bytes = sourceId.toUtf8();
    return QStringLiteral("__vtm_source_%1_%2__%3")
        .arg(bytes.size()).arg(QString::fromLatin1(bytes.toHex()), id);
}

QString sourceRuntimeModelId(const QString& sourceId, const QString& kind,
                             const QString& id)
{
    return QStringLiteral("__vtm_source_%1_%2__%3")
        .arg(QString::fromLatin1(sourceId.toUtf8().toHex()), kind, id);
}

QJsonObject remapConditionIds(QJsonObject condition,
                              const QHash<QString, QString>& ids)
{
    const QString id = condition.value(QStringLiteral("telemetryId")).toString();
    if (ids.contains(id)) condition.insert(QStringLiteral("telemetryId"), ids.value(id));
    if (condition.value(QStringLiteral("children")).isArray()) {
        QJsonArray children;
        for (const QJsonValue& child : condition.value(QStringLiteral("children")).toArray())
            children.append(remapConditionIds(child.toObject(), ids));
        condition.insert(QStringLiteral("children"), children);
    }
    return condition;
}

void remapPacketModelIds(QJsonObject* model,
                         const QHash<QString, QString>& templateIds,
                         const QHash<QString, QString>& packetIds)
{
    QJsonArray templates;
    for (const QJsonValue& value : model->value(QStringLiteral("templates")).toArray()) {
        QJsonObject item = value.toObject();
        const QString id = item.value(QStringLiteral("id")).toString();
        if (templateIds.contains(id)) item.insert(QStringLiteral("id"), templateIds.value(id));
        templates.append(item);
    }
    if (model->value(QStringLiteral("templates")).isArray())
        model->insert(QStringLiteral("templates"), templates);
    QJsonArray packets;
    for (const QJsonValue& value : model->value(QStringLiteral("packets")).toArray()) {
        QJsonObject item = value.toObject();
        const QString id = item.value(QStringLiteral("id")).toString();
        const QString templateId = item.value(QStringLiteral("templateId")).toString();
        if (packetIds.contains(id)) item.insert(QStringLiteral("id"), packetIds.value(id));
        if (templateIds.contains(templateId))
            item.insert(QStringLiteral("templateId"), templateIds.value(templateId));
        packets.append(item);
    }
    if (model->value(QStringLiteral("packets")).isArray())
        model->insert(QStringLiteral("packets"), packets);
}

void remapSourceDefinitions(QVector<TelemetryDefinition>* definitions,
                            const QString& sourceId,
                            const QHash<QString, QString>& ids)
{
    if (!definitions || ids.isEmpty()) return;
    for (TelemetryDefinition& definition : *definitions) {
        const QString originalId = definition.id;
        if (!ids.contains(originalId)) continue;
        if (definition.originalId.isEmpty()) definition.originalId = originalId;
        if (!definition.aliases.contains(originalId)) definition.aliases.append(originalId);
        const QString sourceAlias = sourceId + QLatin1Char('/') + originalId;
        if (!definition.aliases.contains(sourceAlias)) definition.aliases.append(sourceAlias);
        definition.id = ids.value(originalId);
        definition.decodeCondition = remapConditionIds(definition.decodeCondition, ids);
        if (ids.contains(definition.sourceFieldId))
            definition.sourceFieldId = ids.value(definition.sourceFieldId);
        if (ids.contains(definition.signTelemetryId))
            definition.signTelemetryId = ids.value(definition.signTelemetryId);
        if (!definition.formula) continue;
        for (QString& dependency : definition.formula->dependencies)
            if (ids.contains(dependency)) dependency = ids.value(dependency);
        definition.formula->expression = remapFormulaReferences(
            definition.formula->expression, ids);
    }
}

QJsonObject remapSourceConditions(QJsonObject model,
                                  const QHash<QString, QString>& ids)
{
    if (!model.value(QStringLiteral("packets")).isArray()) return model;
    QJsonArray packets;
    for (const QJsonValue& value : model.value(QStringLiteral("packets")).toArray()) {
        QJsonObject packet = value.toObject();
        if (packet.value(QStringLiteral("condition")).isObject())
            packet.insert(QStringLiteral("condition"),
                          remapConditionIds(packet.value(QStringLiteral("condition")).toObject(),
                                            ids));
        packets.append(packet);
    }
    model.insert(QStringLiteral("packets"), packets);
    return model;
}

bool readNumber(const QJsonObject& object, const char* key, double defaultValue,
                double* value, int itemIndex, QString* error)
{
    if (!object.contains(QLatin1String(key))) {
        *value = defaultValue;
        return true;
    }
    const QJsonValue jsonValue = object.value(QLatin1String(key));
    if (!jsonValue.isDouble()) {
        return fail(error, QStringLiteral("第 %1 个遥测定义的 %2 不是数字。")
                               .arg(itemIndex + 1).arg(QLatin1String(key)));
    }
    *value = jsonValue.toDouble();
    return true;
}

bool readInteger(const QJsonObject& object, const char* key, qint64 defaultValue,
                 qint64* value, int itemIndex, QString* error)
{
    const QJsonValue jsonValue = object.value(QLatin1String(key));
    if (jsonValue.isUndefined()) {
        *value = defaultValue;
        return true;
    }
    if (!jsonValue.isDouble()) {
        return fail(error, QStringLiteral("第 %1 个遥测定义的 %2 不是整数。")
                               .arg(itemIndex + 1).arg(QLatin1String(key)));
    }
    *value = jsonValue.toInteger(defaultValue);
    return true;
}

bool readStringMap(const QJsonValue& value, QMap<qint64, QString>* mapping,
                   const QString& field, int itemIndex, QString* error)
{
    if (value.isUndefined()) return true;
    if (!value.isObject()) {
        return fail(error, QStringLiteral("第 %1 个遥测定义的 %2 必须是对象。")
                               .arg(itemIndex + 1).arg(field));
    }
    const QJsonObject object = value.toObject();
    for (auto it = object.constBegin(); it != object.constEnd(); ++it) {
        bool ok = false;
        const qint64 key = it.key().toLongLong(&ok);
        if (!ok || !it.value().isString()) {
            return fail(error, QStringLiteral("第 %1 个遥测定义的 %2 键值非法。")
                                   .arg(itemIndex + 1).arg(field));
        }
        mapping->insert(key, it.value().toString());
    }
    return true;
}

QString formulaTypeName(FormulaType type);
bool formulaTypeFromName(const QString& name, FormulaType* type);

QString semanticTypeName(TelemetrySemanticType type)
{
    switch (type) {
    case TelemetrySemanticType::Enum: return QStringLiteral("Enum");
    case TelemetrySemanticType::BitField: return QStringLiteral("BitField");
    case TelemetrySemanticType::Numeric: return QStringLiteral("Numeric");
    }
    return QStringLiteral("Numeric");
}

bool semanticTypeFromName(const QString& name, TelemetrySemanticType* type)
{
    if (!type) return false;
    if (name == QStringLiteral("Numeric")) *type = TelemetrySemanticType::Numeric;
    else if (name == QStringLiteral("Enum")) *type = TelemetrySemanticType::Enum;
    else if (name == QStringLiteral("BitField")) *type = TelemetrySemanticType::BitField;
    else return false;
    return true;
}

bool readPositions(const QJsonValue& value, QVector<TelemetryPosition>* positions,
                   const QString& id, QString* error)
{
    if (value.isUndefined()) return true;
    if (!value.isArray())
        return fail(error, QStringLiteral("遥测 %1 的 positions 必须是数组。").arg(id));
    QVector<TelemetryPosition> parsed;
    for (const QJsonValue& itemValue : value.toArray()) {
        if (!itemValue.isObject())
            return fail(error, QStringLiteral("遥测 %1 的 position 项必须是对象。").arg(id));
        const QJsonObject item = itemValue.toObject();
        for (auto it = item.begin(); it != item.end(); ++it)
            if (it.key() != QStringLiteral("byteOffset") && it.key() != QStringLiteral("bit"))
                return fail(error, QStringLiteral("遥测 %1 的 position 项包含未知字段“%2”。")
                                   .arg(id, it.key()));
        const QJsonValue byteValue = item.value(QStringLiteral("byteOffset"));
        const QJsonValue bitValue = item.value(QStringLiteral("bit"));
        const qint64 byteOffset = byteValue.isDouble() ? byteValue.toInteger(-1) : -1;
        const qint64 bit = bitValue.isDouble() ? bitValue.toInteger(-2) : -2;
        if (byteOffset < 0 || bit < -1 || bit > 7)
            return fail(error, QStringLiteral("遥测 %1 的 position byteOffset/bit 无效。").arg(id));
        parsed.append({byteOffset, static_cast<int>(bit)});
    }
    *positions = std::move(parsed);
    return true;
}

bool readPacketBindings(const QJsonValue& value,
                        QVector<TelemetryPacketBinding>* bindings,
                        const QString& id, QString* error)
{
    if (value.isUndefined()) return true;
    if (!value.isArray())
        return fail(error, QStringLiteral("遥测 %1 的 packetBindings 必须是数组。").arg(id));
    QVector<TelemetryPacketBinding> parsed;
    for (const QJsonValue& itemValue : value.toArray()) {
        if (!itemValue.isObject())
            return fail(error, QStringLiteral("遥测 %1 的 packetBinding 项必须是对象。").arg(id));
        const QJsonObject item = itemValue.toObject();
        for (auto it = item.begin(); it != item.end(); ++it)
            if (it.key() != QStringLiteral("packetId") && it.key() != QStringLiteral("sourceId"))
                return fail(error, QStringLiteral("遥测 %1 的 packetBinding 包含未知字段“%2”。")
                                   .arg(id, it.key()));
        TelemetryPacketBinding binding;
        binding.packetId = item.value(QStringLiteral("packetId")).toString().trimmed();
        binding.sourceId = item.value(QStringLiteral("sourceId")).toString().trimmed();
        if (binding.packetId.isEmpty()
            || (item.contains(QStringLiteral("sourceId"))
                && !item.value(QStringLiteral("sourceId")).isString()))
            return fail(error, QStringLiteral("遥测 %1 的 packetBinding packetId/sourceId 无效。").arg(id));
        parsed.append(std::move(binding));
    }
    *bindings = std::move(parsed);
    return true;
}

QJsonObject formulaToJson(const FormulaDefinition& formula)
{
    QJsonObject result{{QStringLiteral("type"), formulaTypeName(formula.type)}};
    if (!formula.formulaId.isEmpty())
        result.insert(QStringLiteral("formulaId"), formula.formulaId);
    if (!formula.expression.isEmpty())
        result.insert(QStringLiteral("expression"), formula.expression);
    if (!formula.dependencies.isEmpty()) {
        QJsonArray dependencies;
        for (const QString& dependency : formula.dependencies)
            dependencies.append(dependency);
        result.insert(QStringLiteral("dependencies"), dependencies);
    }
    if (!formula.parameters.isEmpty())
        result.insert(QStringLiteral("parameters"),
                      QJsonObject::fromVariantMap(formula.parameters));
    if (!formula.outputUnit.isEmpty())
        result.insert(QStringLiteral("outputUnit"), formula.outputUnit);
    if (formula.maxAgeMs != 100)
        result.insert(QStringLiteral("maxAgeMs"), formula.maxAgeMs);
    if (formula.missingPolicy == MissingDependencyPolicy::KeepLast)
        result.insert(QStringLiteral("missingPolicy"), QStringLiteral("KeepLast"));
    else if (formula.missingPolicy == MissingDependencyPolicy::UseDefault)
        result.insert(QStringLiteral("missingPolicy"), QStringLiteral("UseDefault"));
    return result;
}

bool formulaFromJson(const QJsonValue& value, FormulaDefinition* formula,
                     const QString& id, QString* error)
{
    if (!value.isObject())
        return fail(error, QStringLiteral("遥测 %1 的 conversion.formula 必须是对象。").arg(id));
    const QJsonObject object = value.toObject();
    if (!formulaTypeFromName(object.value(QStringLiteral("type")).toString(), &formula->type))
        return fail(error, QStringLiteral("遥测 %1 的 formula.type 无法识别。").arg(id));
    formula->formulaId = object.value(QStringLiteral("formulaId")).toString();
    formula->expression = object.value(QStringLiteral("expression")).toString();
    const QJsonValue dependencies = object.value(QStringLiteral("dependencies"));
    if (!dependencies.isUndefined() && !dependencies.isArray())
        return fail(error, QStringLiteral("遥测 %1 的 formula.dependencies 必须是数组。").arg(id));
    for (const QJsonValue& dependency : dependencies.toArray()) {
        if (!dependency.isString())
            return fail(error, QStringLiteral("遥测 %1 的 formula.dependencies 必须是字符串数组。").arg(id));
        formula->dependencies.append(dependency.toString());
    }
    if (!object.value(QStringLiteral("parameters")).isUndefined()
        && !object.value(QStringLiteral("parameters")).isObject())
        return fail(error, QStringLiteral("遥测 %1 的 formula.parameters 必须是对象。").arg(id));
    formula->parameters = object.value(QStringLiteral("parameters")).toObject().toVariantMap();
    formula->outputUnit = object.value(QStringLiteral("outputUnit")).toString();
    qint64 maxAgeMs = formula->maxAgeMs;
    if (!readInteger(object, "maxAgeMs", 100, &maxAgeMs, 0, error)
        || maxAgeMs < 0 || maxAgeMs > std::numeric_limits<int>::max())
        return fail(error, QStringLiteral("遥测 %1 的 formula.maxAgeMs 无效。").arg(id));
    formula->maxAgeMs = static_cast<int>(maxAgeMs);
    const QString missing = object.value(QStringLiteral("missingPolicy"))
        .toString(QStringLiteral("Invalid"));
    if (missing == QStringLiteral("KeepLast")) formula->missingPolicy = MissingDependencyPolicy::KeepLast;
    else if (missing == QStringLiteral("UseDefault")) formula->missingPolicy = MissingDependencyPolicy::UseDefault;
    else if (missing == QStringLiteral("Invalid")) formula->missingPolicy = MissingDependencyPolicy::Invalid;
    else return fail(error, QStringLiteral("遥测 %1 的 formula.missingPolicy 无效。").arg(id));
    return true;
}

bool validateTypedFormula(const TelemetryDefinition& definition, QString* error)
{
    if (definition.formula && definition.formula->type == FormulaType::Direct
        && !definition.formula->parameters.isEmpty()) {
        return fail(error, QStringLiteral(
            "遥测 %1 的 Direct formula 含未定义且不会执行的 parameters（%2）；不能按直读公式保存。")
            .arg(definition.id,
                 definition.formula->parameters.keys().join(QStringLiteral(", "))));
    }
    return true;
}

bool validateLegacyConversionProjection(const TelemetryDefinition& definition,
                                        const QJsonObject& legacy, QString* error)
{
    if (!validateTypedFormula(definition, error)) return false;

    const QString function = legacy.value(QStringLiteral("FuncStr")).toString().trimmed();
    const QString coefficient = legacy.value(QStringLiteral("Coeff")).toString().trimmed();
    if (function != QStringLiteral("FuncIfelse")
        && !coefficient.contains(QStringLiteral("FuncIfelse功能未实现")))
        return true;

    static const QRegularExpression executableIfElse(
        QStringLiteral("(^|[^A-Za-z0-9_])ifelse\\s*\\("),
        QRegularExpression::CaseInsensitiveOption);
    const bool reconstructed = definition.formula
        && (definition.formula->type == FormulaType::ArithmeticExpression
            || definition.formula->type == FormulaType::DerivedExpression
            || definition.formula->type == FormulaType::CustomRegisteredFunction)
        && executableIfElse.match(definition.formula->expression).hasMatch();
    if (reconstructed) return true;

    return fail(error, QStringLiteral(
        "遥测 %1 的旧转换 FuncStr=%2 / Coeff=%3 没有可执行的 Case、Expression、Default；"
        "不能将它投影为直读或静默丢弃。请重新导入并补齐可执行转换。")
        .arg(definition.id,
             function.isEmpty() ? QStringLiteral("（空）") : function,
             coefficient.isEmpty() ? QStringLiteral("（空）") : coefficient));
}

bool isSafeIdentityFormula(const TelemetryDefinition& definition)
{
    if (!definition.formula || definition.isDerived || !definition.signTelemetryId.isEmpty()
        || definition.formula->missingPolicy != MissingDependencyPolicy::Invalid
        || definition.formula->maxAgeMs != 100
        || !definition.formula->dependencies.isEmpty()
        || !definition.formula->formulaId.isEmpty()
        || (!definition.formula->outputUnit.isEmpty()
            && definition.formula->outputUnit != definition.unit)
        || definition.scale.value_or(1.0) != 1.0 || definition.bias != 0.0
        || (definition.engineeringType.has_value()
            && *definition.engineeringType != TelemetryDataType::Float64))
        return false;
    const FormulaDefinition& formula = *definition.formula;
    if (formula.type == FormulaType::Direct) {
        const QString expression = formula.expression.trimmed();
        return formula.parameters.isEmpty()
            && (expression.isEmpty() || expression == QStringLiteral("raw"));
    }
    if (formula.type != FormulaType::Linear || formula.parameters.size() != 2
        || !formula.parameters.contains(QStringLiteral("k"))
        || !formula.parameters.contains(QStringLiteral("b"))) return false;
    bool kOk = false;
    bool bOk = false;
    const double k = formula.parameters.value(QStringLiteral("k")).toDouble(&kOk);
    const double b = formula.parameters.value(QStringLiteral("b")).toDouble(&bOk);
    return kOk && bOk && k == 1.0 && b == 0.0;
}

TelemetryDefinition serializationDefinition(const TelemetryDefinition& definition)
{
    TelemetryDefinition result = definition;
    if (isSafeIdentityFormula(result)) {
        result.formula.reset();
        // FormulaEngine evaluates even a direct raw identity through binary64.
        // Preserve that observable engineering kind when the raw type is integer.
        if (!result.engineeringType.has_value()
            && result.dataType != TelemetryDataType::Float64)
            result.engineeringType = TelemetryDataType::Float64;
    }
    return result;
}

QString formulaTypeName(FormulaType type)
{
    static const QStringList names{QStringLiteral("Direct"), QStringLiteral("Linear"),
        QStringLiteral("ArithmeticExpression"), QStringLiteral("PiecewiseLinear"),
        QStringLiteral("LookupTable"), QStringLiteral("Polynomial"),
        QStringLiteral("DerivedExpression"), QStringLiteral("CustomRegisteredFunction")};
    return names.at(static_cast<int>(type));
}

bool formulaTypeFromName(const QString& name, FormulaType* type)
{
    for (int index = 0; index <= static_cast<int>(FormulaType::CustomRegisteredFunction); ++index) {
        const auto candidate = static_cast<FormulaType>(index);
        if (name.compare(formulaTypeName(candidate), Qt::CaseInsensitive) == 0
            || name == QString::number(index)) {
            *type = candidate;
            return true;
        }
    }
    return false;
}

bool isArrayType(TelemetryDataType type)
{
    const QString name = ProtocolJsonCodec::dataTypeToString(type);
    return name.endsWith(QStringLiteral("Array"));
}

int typeWidthBits(TelemetryDataType type)
{
    switch (type) {
    case TelemetryDataType::UInt8: case TelemetryDataType::Int8:
    case TelemetryDataType::Boolean: case TelemetryDataType::Enum:
    case TelemetryDataType::BitField: return 8;
    case TelemetryDataType::UInt16: case TelemetryDataType::Int16: return 16;
    case TelemetryDataType::UInt32: case TelemetryDataType::Int32:
    case TelemetryDataType::Float32: return 32;
    case TelemetryDataType::UInt64: case TelemetryDataType::Int64:
    case TelemetryDataType::Float64: return 64;
    case TelemetryDataType::UInt8Array: case TelemetryDataType::Int8Array: return 8;
    case TelemetryDataType::UInt16Array: case TelemetryDataType::Int16Array: return 16;
    case TelemetryDataType::UInt32Array: case TelemetryDataType::Int32Array:
    case TelemetryDataType::Float32Array: return 32;
    case TelemetryDataType::Float64Array: return 64;
    }
    return 8;
}

int normalizedIntegerWidth(int bits)
{
    if (bits <= 8) return 8;
    if (bits <= 16) return 16;
    if (bits <= 32) return 32;
    return 64;
}

TelemetryDataType integerTypeForWidth(bool signedValue, int bits, bool array)
{
    const int width = normalizedIntegerWidth(bits);
    if (array) {
        if (signedValue) {
            return width == 8 ? TelemetryDataType::Int8Array
                : width == 16 ? TelemetryDataType::Int16Array
                : TelemetryDataType::Int32Array;
        }
        return width == 8 ? TelemetryDataType::UInt8Array
            : width == 16 ? TelemetryDataType::UInt16Array
            : width == 32 ? TelemetryDataType::UInt32Array
            : TelemetryDataType::UInt8Array;
    }
    if (signedValue) {
        return width == 8 ? TelemetryDataType::Int8
            : width == 16 ? TelemetryDataType::Int16
            : width == 32 ? TelemetryDataType::Int32 : TelemetryDataType::Int64;
    }
    return width == 8 ? TelemetryDataType::UInt8
        : width == 16 ? TelemetryDataType::UInt16
        : width == 32 ? TelemetryDataType::UInt32 : TelemetryDataType::UInt64;
}

int definitionIntegerWidth(const TelemetryDefinition& definition)
{
    if (definition.bitWidth > 0)
        return normalizedIntegerWidth(definition.bitWidth);
    if (definition.declaredLength > 0)
        return normalizedIntegerWidth(static_cast<int>(qMin<qint64>(64,
                                                                    definition.declaredLength * 8)));
    return typeWidthBits(definition.dataType);
}

QString normalizedSemanticName(QString text)
{
    text = text.trimmed();
    if (text.endsWith(QStringLiteral("（数组）")))
        text.chop(4);
    if (text == QStringLiteral("无符号整型")) return QStringLiteral("无符号整数");
    if (text == QStringLiteral("双精度浮点")) return QStringLiteral("双精度浮点数");
    if (text == QStringLiteral("单精度浮点")) return QStringLiteral("单精度浮点数");
    return text;
}

bool referencedCondition(const QJsonValue& referenceValue, const QJsonObject& definitions,
                        const QString& location, QJsonObject* condition, QString* error)
{
    if (!referenceValue.isString() || referenceValue.toString().trimmed().isEmpty())
        return fail(error, QStringLiteral("%1 缺少有效 conditionRef。").arg(location));
    const QString reference = referenceValue.toString();
    const QJsonValue definitionValue = definitions.value(reference);
    if (!definitionValue.isObject())
        return fail(error, QStringLiteral("%1 引用不存在的 Condition“%2”。")
                              .arg(location, reference));
    QJsonObject normalized;
    QString normalizeError;
    if (!ProtocolCondition::normalize(definitionValue.toObject(), &normalized,
                                      &normalizeError)
        || normalized.isEmpty())
        return fail(error, QStringLiteral("Condition“%1”无效：%2")
                              .arg(reference, normalizeError));
    *condition = normalized;
    return true;
}

bool expandConditionReferences(const QJsonObject& input, QJsonObject* output,
                               QString* error)
{
    if (!output) return fail(error, QStringLiteral("协议输出参数为空。"));
    QJsonObject root = input;
    if (input.contains(QStringLiteral("conditionDefinitions"))
        && !input.value(QStringLiteral("conditionDefinitions")).isObject())
        return fail(error, QStringLiteral("conditionDefinitions 必须是对象。"));
    const QJsonObject definitions = input.value(QStringLiteral("conditionDefinitions")).toObject();
    for (auto it = definitions.constBegin(); it != definitions.constEnd(); ++it) {
        if (!it.value().isObject())
            return fail(error, QStringLiteral("Condition“%1”必须是对象。").arg(it.key()));
        QJsonObject normalized;
        QString normalizeError;
        if (!ProtocolCondition::normalize(it.value().toObject(), &normalized,
                                          &normalizeError)
            || normalized.isEmpty())
            return fail(error, QStringLiteral("Condition“%1”无效：%2")
                                  .arg(it.key(), normalizeError));
    }
    QJsonArray telemetry;
    for (int index = 0; index < input.value(QStringLiteral("telemetry")).toArray().size(); ++index) {
        QJsonObject item = input.value(QStringLiteral("telemetry")).toArray().at(index).toObject();
        const QString location = QStringLiteral("第 %1 个遥测定义").arg(index + 1);
        if (item.contains(QStringLiteral("conditionRef"))) {
            if (item.contains(QStringLiteral("decodeCondition")))
                return fail(error, QStringLiteral("%1 不能同时包含 conditionRef 和 decodeCondition。")
                                      .arg(location));
            QJsonObject condition;
            if (!referencedCondition(item.value(QStringLiteral("conditionRef")), definitions,
                                     location, &condition, error)) return false;
            item.remove(QStringLiteral("conditionRef"));
            item.insert(QStringLiteral("decodeCondition"), condition);
        } else if (item.contains(QStringLiteral("decodeCondition"))) {
            if (!item.value(QStringLiteral("decodeCondition")).isObject())
                return fail(error, QStringLiteral("%1 decodeCondition 必须是对象。")
                                      .arg(location));
            QJsonObject condition;
            QString normalizeError;
            if (!ProtocolCondition::normalize(
                    item.value(QStringLiteral("decodeCondition")).toObject(),
                    &condition, &normalizeError))
                return fail(error, QStringLiteral("%1 decodeCondition 无效：%2")
                                      .arg(location, normalizeError));
            if (condition.isEmpty()) item.remove(QStringLiteral("decodeCondition"));
            else item.insert(QStringLiteral("decodeCondition"), condition);
        }
        telemetry.append(item);
    }
    if (input.contains(QStringLiteral("telemetry")))
        root.insert(QStringLiteral("telemetry"), telemetry);

    QJsonObject model = input.value(QStringLiteral("telemetryModel")).toObject();
    if (!model.isEmpty()) {
        QJsonArray packets;
        const QJsonArray packetArray = model.value(QStringLiteral("packets")).toArray();
        for (int index = 0; index < packetArray.size(); ++index) {
            QJsonObject packet = packetArray.at(index).toObject();
            const QString location = QStringLiteral("telemetryModel 第 %1 个 packet")
                .arg(index + 1);
            if (packet.contains(QStringLiteral("conditionRef"))) {
                if (packet.contains(QStringLiteral("condition")))
                    return fail(error, QStringLiteral("%1 不能同时包含 conditionRef 和 condition。")
                                          .arg(location));
                QJsonObject condition;
                if (!referencedCondition(packet.value(QStringLiteral("conditionRef")), definitions,
                                         location, &condition, error)) return false;
                packet.remove(QStringLiteral("conditionRef"));
                packet.insert(QStringLiteral("condition"), condition);
            } else if (packet.contains(QStringLiteral("condition"))) {
                if (!packet.value(QStringLiteral("condition")).isObject())
                    return fail(error, QStringLiteral("%1 condition 必须是对象。")
                                          .arg(location));
                QJsonObject condition;
                QString normalizeError;
                if (!ProtocolCondition::normalize(packet.value(QStringLiteral("condition")).toObject(),
                                                  &condition, &normalizeError))
                    return fail(error, QStringLiteral("%1 condition 无效：%2")
                                          .arg(location, normalizeError));
                if (condition.isEmpty()) packet.remove(QStringLiteral("condition"));
                else packet.insert(QStringLiteral("condition"), condition);
            }
            packets.append(packet);
        }
        if (model.contains(QStringLiteral("packets")))
            model.insert(QStringLiteral("packets"), packets);
        root.insert(QStringLiteral("telemetryModel"), model);
    }
    root.remove(QStringLiteral("conditionDefinitions"));
    *output = root;
    if (error) error->clear();
    return true;
}

QString conditionKey(const QJsonObject& condition)
{
    return QString::fromUtf8(QJsonDocument(condition).toJson(QJsonDocument::Compact));
}

QString registerCondition(const QJsonObject& source, QHash<QString, QString>* ids,
                          QJsonObject* definitions)
{
    if (!ids || !definitions || source.isEmpty()) return {};
    QJsonObject condition;
    if (!ProtocolCondition::normalize(source, &condition) || condition.isEmpty()) return {};
    const QString key = conditionKey(condition);
    const auto found = ids->constFind(key);
    if (found != ids->cend()) return found.value();
    const QString id = QStringLiteral("C%1").arg(ids->size() + 1);
    ids->insert(key, id);
    definitions->insert(id, condition);
    return id;
}

QJsonArray telemetryPositionsToJson(const QVector<TelemetryPosition>& positions);
QJsonArray packetBindingsToJson(const QVector<TelemetryPacketBinding>& bindings);

QJsonObject telemetryDefinitionToJson(const TelemetryDefinition& sourceDefinition,
                                      QHash<QString, QString>* conditionIds = nullptr,
                                      QJsonObject* conditionDefinitions = nullptr)
{
    const TelemetryDefinition definition = serializationDefinition(sourceDefinition);
    QJsonObject item;
    item.insert(QStringLiteral("id"), definition.id);
    item.insert(QStringLiteral("name"), definition.name);
    if (!definition.originalId.isEmpty() && definition.originalId != definition.id)
        item.insert(QStringLiteral("originalId"), definition.originalId);
    if (!definition.aliases.isEmpty()) {
        QJsonArray aliases;
        for (const QString& alias : definition.aliases) aliases.append(alias);
        item.insert(QStringLiteral("aliases"), aliases);
    }
    if (!definition.subsystem.isEmpty() && definition.subsystem != QStringLiteral("未分类"))
        item.insert(QStringLiteral("subsystem"), definition.subsystem);
    QJsonArray sourceIds;
    QSet<QString> uniqueSourceIds;
    for (const QString& sourceId : definition.sourceIds) {
        const QString normalized = sourceId.trimmed();
        if (!normalized.isEmpty() && !uniqueSourceIds.contains(normalized)) {
            uniqueSourceIds.insert(normalized);
            sourceIds.append(normalized);
        }
    }
    if (!sourceIds.isEmpty()) item.insert(QStringLiteral("sourceIds"), sourceIds);
    if (!definition.description.isEmpty()) item.insert(QStringLiteral("description"), definition.description);
    if (!definition.notes.isEmpty()) item.insert(QStringLiteral("notes"), definition.notes);
    if (!definition.unit.isEmpty()) item.insert(QStringLiteral("unit"), definition.unit);
    if (!definition.normalRange.isEmpty()) item.insert(QStringLiteral("normalRange"), definition.normalRange);
    if (!definition.displayType.isEmpty()) item.insert(QStringLiteral("displayType"), definition.displayType);
    if (!definition.sourceFunction.isEmpty()) item.insert(QStringLiteral("sourceFunction"), definition.sourceFunction);
    if (!definition.sourceCoefficient.isEmpty()) item.insert(QStringLiteral("sourceCoefficient"), definition.sourceCoefficient);
    if (!definition.satelliteAttributes.isEmpty()) item.insert(QStringLiteral("satelliteAttributes"), definition.satelliteAttributes);
    item.insert(QStringLiteral("dataType"), ProtocolJsonCodec::dataTypeToString(definition.dataType));
    if (!definition.rawFloatPaddingMode.isEmpty())
        item.insert(QStringLiteral("rawFloatPaddingMode"), definition.rawFloatPaddingMode);
    if (definition.semanticType != TelemetrySemanticType::Numeric)
        item.insert(QStringLiteral("semanticType"), semanticTypeName(definition.semanticType));
    QJsonObject conversion;
    if (!definition.scale.has_value())
        conversion.insert(QStringLiteral("scale"), QJsonValue(QJsonValue::Null));
    else if (*definition.scale != 1.0)
        conversion.insert(QStringLiteral("scale"), *definition.scale);
    if (definition.bias != 0.0) conversion.insert(QStringLiteral("bias"), definition.bias);
    if (definition.engineeringType.has_value()
        && *definition.engineeringType != definition.dataType)
        conversion.insert(QStringLiteral("outputType"),
                          ProtocolJsonCodec::dataTypeToString(*definition.engineeringType));
    if (definition.formula)
        conversion.insert(QStringLiteral("formula"), formulaToJson(*definition.formula));
    if (!conversion.isEmpty()) item.insert(QStringLiteral("conversion"), conversion);
    if (definition.writable) item.insert(QStringLiteral("writable"), true);
    if (definition.sourceOrder != 0) item.insert(QStringLiteral("sourceOrder"), definition.sourceOrder);
    if (!definition.sourceDocument.isEmpty())
        item.insert(QStringLiteral("sourceDocument"), definition.sourceDocument);
    if (definition.sourceTableIndex != -1)
        item.insert(QStringLiteral("sourceTableIndex"), definition.sourceTableIndex);
    if (definition.sourceRowIndex != -1)
        item.insert(QStringLiteral("sourceRowIndex"), definition.sourceRowIndex);
    if (!definition.sourceSymbol.isEmpty() && definition.sourceSymbol != definition.id)
        item.insert(QStringLiteral("sourceSymbol"), definition.sourceSymbol);
    if (definition.streamPosition != -1)
        item.insert(QStringLiteral("streamPosition"), definition.streamPosition);
    if (definition.streamBit != 7) item.insert(QStringLiteral("streamBit"), definition.streamBit);
    if (definition.declaredLength != -1)
        item.insert(QStringLiteral("declaredLength"), definition.declaredLength);
    if (!definition.positions.isEmpty())
        item.insert(QStringLiteral("positions"), telemetryPositionsToJson(definition.positions));
    if (!definition.packetBindings.isEmpty())
        item.insert(QStringLiteral("packetBindings"), packetBindingsToJson(definition.packetBindings));
    if (!definition.positionRule.isEmpty())
        item.insert(QStringLiteral("positionRule"), definition.positionRule);
    if (definition.elementCount != 1) item.insert(QStringLiteral("elementCount"), definition.elementCount);
    if (definition.elementLength != -1)
        item.insert(QStringLiteral("elementLength"), definition.elementLength);
    QJsonObject enumMapping;
    for (auto it = definition.enumMapping.constBegin(); it != definition.enumMapping.constEnd(); ++it)
        enumMapping.insert(QString::number(it.key()), it.value());
    if (!enumMapping.isEmpty()) item.insert(QStringLiteral("enumMapping"), enumMapping);
    QJsonObject bitMapping;
    for (auto it = definition.bitMapping.constBegin(); it != definition.bitMapping.constEnd(); ++it)
        bitMapping.insert(QString::number(it.key()), it.value());
    if (!bitMapping.isEmpty()) item.insert(QStringLiteral("bitMapping"), bitMapping);
    if (!definition.sourceFieldId.isEmpty())
        item.insert(QStringLiteral("sourceFieldId"), definition.sourceFieldId);
    if (!definition.sourceFieldName.isEmpty())
        item.insert(QStringLiteral("sourceFieldName"), definition.sourceFieldName);
    if (definition.isDerivedBitField) item.insert(QStringLiteral("isDerivedBitField"), true);
    if (definition.bitFieldSigned) item.insert(QStringLiteral("bitFieldSigned"), true);
    if (!definition.signTelemetryId.isEmpty())
        item.insert(QStringLiteral("signTelemetryId"), definition.signTelemetryId);
    if (definition.bitLsb != 0) item.insert(QStringLiteral("bitLsb"), definition.bitLsb);
    if (definition.bitWidth != 0) item.insert(QStringLiteral("bitWidth"), definition.bitWidth);
    if (definition.endianness == Endianness::LittleEndian)
        item.insert(QStringLiteral("endianness"), QStringLiteral("LittleEndian"));
    if (definition.bitNumbering != BitNumbering::Unspecified)
        item.insert(QStringLiteral("bitNumbering"), definition.bitNumbering == BitNumbering::LSB0
            ? QStringLiteral("LSB0") : QStringLiteral("MSB0"));
    if (definition.isDerived) item.insert(QStringLiteral("isDerived"), true);
    if (!definition.enabled) item.insert(QStringLiteral("enabled"), false);
    if (definition.availability != QStringLiteral("available"))
        item.insert(QStringLiteral("availability"), definition.availability);
    if (!definition.decodeCondition.isEmpty()) {
        if (conditionIds && conditionDefinitions) {
            const QString conditionRef = registerCondition(
                definition.decodeCondition, conditionIds, conditionDefinitions);
            if (!conditionRef.isEmpty()) item.insert(QStringLiteral("conditionRef"), conditionRef);
            else item.insert(QStringLiteral("decodeCondition"), definition.decodeCondition);
        } else item.insert(QStringLiteral("decodeCondition"), definition.decodeCondition);
    }
    if (definition.payloadByteOrderOverride.has_value())
        item.insert(QStringLiteral("payloadByteOrderOverride"),
            *definition.payloadByteOrderOverride == Endianness::LittleEndian
                ? QStringLiteral("little") : QStringLiteral("big"));
    return item;
}

bool parseLegacySingleCondition(const QString& text, QJsonObject* condition)
{
    static const QRegularExpression expression(
        QStringLiteral("^\\s*([^\\s<>=!]+)\\s*(>=|<=|!=|==|=|>|<|不等于|不等|大于等于|小于等于|等于|大于|小于)\\s*(\\S+)\\s*$"));
    const QRegularExpressionMatch match = expression.match(text);
    if (!match.hasMatch()) return false;
    if (QRegularExpression(QStringLiteral("[<>=!]")).match(match.captured(3)).hasMatch())
        return false;
    QJsonObject raw{{QStringLiteral("kind"), QStringLiteral("criterion")},
                    {QStringLiteral("telemetryId"), match.captured(1)},
                    {QStringLiteral("operator"), match.captured(2)},
                    {QStringLiteral("value"), match.captured(3)}};
    return ProtocolCondition::normalize(raw, condition) && !condition->isEmpty();
}

bool parseLegacyPositions(const QString& text, const QString& byteOrder,
                          bool preserveDeclaredOrder,
                          QVector<TelemetryPosition>* positions, QString* error)
{
    if (!positions) return false;
    QVector<TelemetryPosition> parsed;
    static const QRegularExpression pattern(QStringLiteral("^(\\d+)(?:\\.(\\d+))?$"));
    for (const QString& tokenValue : text.split(QRegularExpression(QStringLiteral("[,，]")),
                                               Qt::SkipEmptyParts)) {
        const QRegularExpressionMatch match = pattern.match(tokenValue.trimmed());
        if (!match.hasMatch()) {
            if (error) *error = QStringLiteral("ParaPos 项“%1”无法还原。").arg(tokenValue);
            return false;
        }
        bool byteOk = false;
        const qint64 byteOffset = match.captured(1).toLongLong(&byteOk);
        int bit = -1;
        if (!match.captured(2).isEmpty()) {
            bool bitOk = false;
            bit = match.captured(2).toInt(&bitOk);
            if (!bitOk || bit < 0 || bit > 7) {
                if (error) *error = QStringLiteral("ParaPos 位号“%1”无效。").arg(tokenValue);
                return false;
            }
        }
        if (!byteOk || byteOffset < 0) {
            if (error) *error = QStringLiteral("ParaPos 字节位置“%1”无效。").arg(tokenValue);
            return false;
        }
        parsed.append({byteOffset, bit});
    }
    if (parsed.isEmpty()) {
        if (error) *error = QStringLiteral("ParaPos 为空。");
        return false;
    }
    const bool explicitBits = std::any_of(parsed.cbegin(), parsed.cend(),
        [](const TelemetryPosition& position) { return position.bit >= 0; });
    if (!preserveDeclaredOrder && !explicitBits) {
        const bool intel = byteOrder.trimmed() == QStringLiteral("Intel");
        std::stable_sort(parsed.begin(), parsed.end(), [intel](const TelemetryPosition& left,
                                                               const TelemetryPosition& right) {
            return intel ? left.byteOffset < right.byteOffset
                         : left.byteOffset > right.byteOffset;
        });
    }
    *positions = std::move(parsed);
    if (error) error->clear();
    return true;
}

bool positionSequenceNeedsExplicitStorage(const QVector<TelemetryPosition>& positions,
                                          const TelemetryDefinition& definition,
                                          Endianness endianness)
{
    const bool hasWholeBytes = std::any_of(positions.cbegin(), positions.cend(),
        [](const TelemetryPosition& position) { return position.bit < 0; });
    const bool hasSingleBits = std::any_of(positions.cbegin(), positions.cend(),
        [](const TelemetryPosition& position) { return position.bit >= 0; });
    if (hasWholeBytes && hasSingleBits) return true;
    if (hasWholeBytes) {
        qint64 first = positions.first().byteOffset;
        qint64 last = first;
        for (const TelemetryPosition& position : positions) {
            if (position.bit >= 0) return true;
            first = qMin(first, position.byteOffset);
            last = qMax(last, position.byteOffset);
        }
        if (last - first + 1 != positions.size()) return true;
        for (qsizetype index = 0; index < positions.size(); ++index) {
            const qint64 expected = endianness == Endianness::LittleEndian
                ? last - index : first + index;
            if (positions.at(index).byteOffset != expected) return true;
        }
        return false;
    }
    if (positions.isEmpty()) return true;
    const qint64 first = positions.first().byteOffset * 8 + (7 - positions.first().bit);
    for (qsizetype index = 0; index < positions.size(); ++index) {
        const TelemetryPosition& position = positions.at(index);
        if (position.bit < 0
            || position.byteOffset * 8 + (7 - position.bit) != first + index) return true;
    }
    const qint64 firstByte = positions.first().byteOffset;
    const qint64 lastByte = positions.last().byteOffset;
    const qint64 span = lastByte - firstByte + 1;
    if (definition.isDerivedBitField || definition.bitNumbering == BitNumbering::MSB0
        || definition.streamPosition != firstByte
        || definition.streamBit != 7 - positions.first().bit
        || (endianness == Endianness::LittleEndian && span > 1))
        return true;
    // Explicit ParaPos bit lists are ordered MSB-to-LSB even when BytesOrder
    // says Intel. The implicit bit-field path reverses multi-byte extraction
    // for LittleEndian and may apply a different bit-numbering origin. A
    // matching BigEndian LSB0 span, or a matching single-byte LSB0 span, can
    // use the compact layout.
    return false;
}

bool positionSequenceMatchesDefinitionSpan(const QVector<TelemetryPosition>& positions,
                                           const TelemetryDefinition& definition)
{
    if (positions.isEmpty()) return false;
    qint64 firstByte = positions.first().byteOffset;
    qint64 lastByte = firstByte;
    qint64 width = 0;
    bool hasWholeBytes = false;
    bool hasSingleBits = false;
    for (const TelemetryPosition& position : positions) {
        firstByte = qMin(firstByte, position.byteOffset);
        lastByte = qMax(lastByte, position.byteOffset);
        if (position.bit < 0) {
            hasWholeBytes = true;
            width += 8;
        } else {
            hasSingleBits = true;
            ++width;
        }
    }
    if (hasWholeBytes && hasSingleBits) return false;
    if (definition.streamPosition < 0 || definition.declaredLength <= 0) return false;
    if (hasSingleBits && definition.bitWidth <= 0) return false;
    const qint64 span = lastByte - firstByte + 1;
    if (definition.streamPosition >= 0 && definition.streamPosition != firstByte) return false;
    if (definition.declaredLength > 0 && definition.declaredLength != span) return false;
    if (hasWholeBytes && (width / 8 != span || positions.size() != span)) return false;
    if (hasSingleBits && definition.bitWidth > 0 && definition.bitWidth != width) return false;
    return true;
}

bool fillMissingPositionBounds(TelemetryDefinition* definition, QString* error)
{
    if (!definition || definition->positions.isEmpty()) return true;
    qint64 firstByte = definition->positions.first().byteOffset;
    qint64 lastByte = firstByte;
    for (const TelemetryPosition& position : definition->positions) {
        firstByte = qMin(firstByte, position.byteOffset);
        lastByte = qMax(lastByte, position.byteOffset);
    }
    if (firstByte < 0 || lastByte < firstByte
        || (firstByte == 0 && lastByte == std::numeric_limits<qint64>::max()))
        return fail(error, QStringLiteral("遥测 %1 的 positions 无法表示有效物理范围。")
                           .arg(definition->id));
    if (definition->streamPosition < 0) definition->streamPosition = firstByte;
    if (definition->declaredLength < 0)
        definition->declaredLength = lastByte - firstByte + 1;
    if (definition->streamPosition < 0 || definition->declaredLength <= 0)
        return fail(error, QStringLiteral(
            "遥测 %1 的 positions 已还原，但显式 streamPosition/declaredLength 无效。")
            .arg(definition->id));
    return true;
}

QJsonArray telemetryPositionsToJson(const QVector<TelemetryPosition>& positions)
{
    QJsonArray result;
    for (const TelemetryPosition& position : positions)
        result.append(QJsonObject{{QStringLiteral("byteOffset"), position.byteOffset},
                                  {QStringLiteral("bit"), position.bit}});
    return result;
}

QJsonArray packetBindingsToJson(const QVector<TelemetryPacketBinding>& bindings)
{
    QJsonArray result;
    for (const TelemetryPacketBinding& binding : bindings) {
        QJsonObject item{{QStringLiteral("packetId"), binding.packetId}};
        if (!binding.sourceId.isEmpty())
            item.insert(QStringLiteral("sourceId"), binding.sourceId);
        result.append(item);
    }
    return result;
}

bool parseLegacyGroupId(const QString& text, QByteArray* groupId, int* embeddedSelector)
{
    if (!groupId || !embeddedSelector) return false;
    QByteArray parsed;
    const QStringList parts = text.trimmed().split(QRegularExpression(QStringLiteral("\\s+")),
                                                   Qt::SkipEmptyParts);
    for (const QString& part : parts) {
        bool ok = false;
        const int value = part.toInt(&ok, 16);
        if (!ok || value < 0 || value > 255) return false;
        parsed.append(static_cast<char>(value));
    }
    if (parsed.size() != 2 && parsed.size() != 3) return false;
    *groupId = parsed.first(2);
    *embeddedSelector = parsed.size() == 3
        ? static_cast<quint8>(parsed.at(2)) : -1;
    return true;
}

bool parseLegacySelector(const QJsonValue& value, bool hexadecimal, int* selector)
{
    if (!selector) return false;
    bool ok = false;
    int parsed = -1;
    if (value.isDouble()) {
        const qint64 number = value.toInteger(-1);
        if (number < 0 || number > 255) return false;
        parsed = static_cast<int>(number);
        ok = true;
    } else if (value.isString()) {
        const QString text = value.toString().trimmed();
        parsed = text.toInt(&ok, hexadecimal ? 16 : 10);
    }
    if (!ok || parsed < 0 || parsed > 255) return false;
    *selector = parsed;
    return true;
}

bool parseLegacyInt(const QJsonValue& value, int defaultValue, int* out)
{
    if (!out) return false;
    if (value.isUndefined() || value.isNull()) { *out = defaultValue; return true; }
    if (value.isDouble()) {
        const qint64 parsed = value.toInteger(-1);
        if (parsed < 0 || parsed > std::numeric_limits<int>::max()) return false;
        *out = static_cast<int>(parsed);
        return true;
    }
    if (value.isString()) {
        bool ok = false;
        const int parsed = value.toString().trimmed().toInt(&ok, 10);
        if (!ok || parsed < 0) return false;
        *out = parsed;
        return true;
    }
    return false;
}

QJsonArray bindingSourceIds(const QJsonObject& legacy)
{
    QJsonArray result;
    for (const QJsonValue& value : legacy.value(
             QStringLiteral("ProtocolSetSourceIds")).toArray())
        appendUnique(&result, value.toString());
    appendUnique(&result, legacy.value(QStringLiteral("ProtocolSetSourceId")).toString());
    return result;
}

bool appendUniqueBinding(QVector<TelemetryPacketBinding>* bindings,
                         const TelemetryPacketBinding& candidate)
{
    if (!bindings) return false;
    const auto found = std::find_if(bindings->cbegin(), bindings->cend(),
        [&](const TelemetryPacketBinding& current) {
            return current.packetId == candidate.packetId
                && current.sourceId == candidate.sourceId;
        });
    if (found != bindings->cend()) return false;
    bindings->append(candidate);
    return true;
}

bool legacyRouteObject(const QJsonObject& legacy, const QString& packetName,
                       QJsonObject* route, QString* error)
{
    const bool satellite = legacy.value(QStringLiteral("SatelliteRoute")).toBool(false);
    QByteArray groupId;
    int embeddedSelector = -1;
    if (!parseLegacyGroupId(legacy.value(QStringLiteral("GroupIdentification")).toString(),
                            &groupId, &embeddedSelector))
        return fail(error, QStringLiteral("报文 %1 的 GroupIdentification 无法规范化。")
                           .arg(packetName));
    int selector = -1;
    if (satellite) {
        if (!parseLegacySelector(legacy.value(QStringLiteral("SatellitePacketIndex")),
                                 false, &selector))
            return fail(error, QStringLiteral("报文 %1 的 SatellitePacketIndex 无效。")
                               .arg(packetName));
    } else {
        const QString resolvedFrame = legacy.value(QStringLiteral("ResolvedFrameIdenti"))
            .toString().trimmed();
        const QString frame = resolvedFrame.isEmpty()
            ? legacy.value(QStringLiteral("FrameIdenti")).toString().trimmed()
            : resolvedFrame;
        if (!frame.isEmpty()) {
            if (!parseLegacySelector(frame, true, &selector))
                return fail(error, QStringLiteral("报文 %1 的 FrameIdenti 无效。").arg(packetName));
        } else if (embeddedSelector >= 0) {
            selector = embeddedSelector;
        } else {
            return fail(error, QStringLiteral("报文 %1 缺少帧选择器。").arg(packetName));
        }
    }
    int dataLength = 0;
    int payloadStart = 6;
    if (!parseLegacyInt(legacy.value(QStringLiteral("GroupDataLength")), 0, &dataLength)
        || !parseLegacyInt(legacy.value(QStringLiteral("DecodeByteStarted")), 6,
                           &payloadStart)
        || dataLength <= payloadStart)
        return fail(error, QStringLiteral("报文 %1 的 GroupDataLength/DecodeByteStarted 无效。")
                           .arg(packetName));
    *route = QJsonObject{
        {QStringLiteral("kind"), satellite ? QStringLiteral("satellite_packet")
                                           : QStringLiteral("group_frame")},
        {QStringLiteral("groupIdHex"), QString::fromLatin1(groupId.toHex().toUpper())
            .replace(QRegularExpression(QStringLiteral("(..)")), QStringLiteral("\\1 "))
            .trimmed()},
        {QStringLiteral("selectorKind"), satellite ? QStringLiteral("satellite_packet_index")
                                                   : QStringLiteral("frame_id_hex")},
        {QStringLiteral("selectorValue"), selector},
        {QStringLiteral("dataLength"), dataLength},
        {QStringLiteral("payloadStartByte"), payloadStart}};
    if (error) error->clear();
    return true;
}

bool legacyPacketCondition(const QJsonObject& legacy, QJsonObject* condition,
                           QString* error)
{
    if (!condition) return false;
    *condition = QJsonObject{};
    const QString telemetryId = legacy.value(QStringLiteral("ConditionTelemetry"))
        .toString().trimmed();
    if (telemetryId.isEmpty()) return true;
    const QString operation = legacy.value(QStringLiteral("ConditionOperation"))
        .toString().trimmed();
    const QString value = legacy.value(QStringLiteral("ConditionValue")).toString().trimmed();
    if (operation.isEmpty() || value.isEmpty())
        return fail(error, QStringLiteral("旧 packet condition 缺少运算符或比较值。"));
    const QJsonObject raw{{QStringLiteral("kind"), QStringLiteral("criterion")},
                          {QStringLiteral("telemetryId"), telemetryId},
                          {QStringLiteral("operator"), operation},
                          {QStringLiteral("value"), value}};
    QString conditionError;
    if (!ProtocolCondition::normalize(raw, condition, &conditionError))
        return fail(error, QStringLiteral("旧 packet condition 无法规范化：%1").arg(conditionError));
    return true;
}

bool projectLegacyProtocol(QVector<TelemetryDefinition>* definitions,
                           const QVector<QJsonObject>& legacyRows,
                           const QJsonObject& protocolRoot, QJsonObject* model,
                           QString* error)
{
    if (!definitions || !model || definitions->size() != legacyRows.size())
        return fail(error, QStringLiteral("旧协议字段投影参数不匹配。"));
    QJsonArray packets = model->value(QStringLiteral("packets")).toArray();
    const QString identity = stableProtocolIdentity(protocolRoot);
    QVector<bool> positionsFromLegacy(definitions->size(), false);
    for (int index = 0; index < definitions->size(); ++index) {
        TelemetryDefinition& definition = (*definitions)[index];
        const QJsonObject& legacy = legacyRows.at(index);
        if (definition.positions.isEmpty()) {
            const QString paraPos = legacy.value(QStringLiteral("ParaPos")).toString().trimmed();
            if (!paraPos.isEmpty()) {
                QVector<TelemetryPosition> positions;
                const bool preserveOrder = legacy.value(QStringLiteral("SatelliteRoute")).toBool(false)
                    || legacy.value(QStringLiteral("SourceFormat")).toString()
                        == QStringLiteral("SatelliteXml");
                QString positionError;
                if (!parseLegacyPositions(paraPos,
                        legacy.value(QStringLiteral("BytesOrder")).toString(), preserveOrder,
                        &positions, &positionError))
                    return fail(error, QStringLiteral("遥测 %1 的 ParaPos 无法投影：%2")
                                       .arg(definition.id, positionError));
                if (definition.semanticType == TelemetrySemanticType::BitField
                    && definition.bitWidth <= 0) {
                    qint64 width = 0;
                    for (const TelemetryPosition& position : positions)
                        width += position.bit < 0 ? 8 : 1;
                    if (width > 0 && width <= 64)
                        definition.bitWidth = static_cast<int>(width);
                }
                definition.positions = std::move(positions);
                positionsFromLegacy[index] = true;
            }
        }
        if (!fillMissingPositionBounds(&definition, error)) return false;
        if (!definition.packetBindings.isEmpty()) continue;

        const bool routed = legacy.value(QStringLiteral("RecordRole")).toString()
            == QStringLiteral("active_frame");
        QString packetName = legacy.value(QStringLiteral("CanonicalPacketName"))
            .toString().trimmed();
        const QString groupName = legacy.value(QStringLiteral("GroupName")).toString().trimmed();
        const QString explicitPacketName = legacy.value(QStringLiteral("PacketName"))
            .toString().trimmed();
        const bool hasLegacyPacketName = !packetName.isEmpty() || !groupName.isEmpty()
            || !explicitPacketName.isEmpty();
        if (packetName.isEmpty())
            packetName = groupName;
        if (packetName.isEmpty())
            packetName = explicitPacketName;
        if (packetName.isEmpty()) packetName = definition.subsystem.trimmed();
        const bool mayCreatePacket = routed || hasLegacyPacketName;
        const QJsonArray sourceIds = bindingSourceIds(legacy);
        if (!routed && (packetName.isEmpty() || packetName == QStringLiteral("未分类"))) continue;

        QJsonObject legacyRoute;
        if (routed && !legacyRouteObject(legacy, packetName, &legacyRoute, error)) return false;
        QJsonObject legacyCondition;
        if (routed && !legacyPacketCondition(legacy, &legacyCondition, error)) return false;
        QStringList requestedSources;
        for (const QJsonValue& source : sourceIds)
            if (source.isString() && !requestedSources.contains(source.toString()))
                requestedSources.append(source.toString());
        if (requestedSources.isEmpty()) {
            QSet<QString> existingOwners;
            bool hasUnownedCandidate = false;
            for (const QJsonValue& packetValue : packets) {
                const QJsonObject packet = packetValue.toObject();
                if (packet.value(QStringLiteral("name")).toString().trimmed() != packetName)
                    continue;
                const QJsonArray owners = packet.value(
                    QStringLiteral("protocolSetSourceIds")).toArray();
                if (owners.isEmpty()) hasUnownedCandidate = true;
                for (const QJsonValue& owner : owners)
                    if (owner.isString() && !owner.toString().isEmpty())
                        existingOwners.insert(owner.toString());
            }
            if (!hasUnownedCandidate && !existingOwners.isEmpty())
                requestedSources = existingOwners.values();
            else requestedSources.append(QString{});
        }

        for (const QString& requestedSource : std::as_const(requestedSources)) {
            QVector<int> candidates;
            for (int packetIndex = 0; packetIndex < packets.size(); ++packetIndex) {
                const QJsonObject packet = packets.at(packetIndex).toObject();
                if (packet.value(QStringLiteral("name")).toString().trimmed() != packetName) continue;
                const QJsonArray owners = packet.value(
                    QStringLiteral("protocolSetSourceIds")).toArray();
                if (!owners.isEmpty() && (requestedSource.isEmpty()
                    || !owners.contains(requestedSource))) continue;
                const bool hasHeaderRoute = !packet.value(QStringLiteral("templateId"))
                    .toString().isEmpty() || !packet.value(QStringLiteral("match")).toArray().isEmpty();
                if (routed && !hasHeaderRoute && packet.contains(QStringLiteral("route"))
                    && packet.value(QStringLiteral("route")).toObject() != legacyRoute) continue;
                candidates.append(packetIndex);
            }
            if (candidates.isEmpty()) {
                // A native subsystem is only a display label. Bind it to an
                // existing PacketDefinition when the names match exactly;
                // create a new packet only when legacy input carries explicit
                // packet identity or a routed frame envelope.
                if (!mayCreatePacket) continue;
                QJsonObject packet{
                    {QStringLiteral("name"), packetName},
                    {QStringLiteral("match"), QJsonArray{}},
                    {QStringLiteral("byte_order"), QStringLiteral("inherit")}};
                if (routed) packet.insert(QStringLiteral("route"), legacyRoute);
                if (!legacyCondition.isEmpty())
                    packet.insert(QStringLiteral("condition"), legacyCondition);
                if (!requestedSource.isEmpty())
                    packet.insert(QStringLiteral("protocolSetSourceIds"),
                                  QJsonArray{requestedSource});
                packet.insert(QStringLiteral("id"),
                              TelemetryProtocolModel::stablePacketDefinitionId(packet, identity));
                packets.append(packet);
                candidates.append(packets.size() - 1);
            }

            for (const int packetIndex : std::as_const(candidates)) {
                QJsonObject packet = packets.at(packetIndex).toObject();
                if (!legacyCondition.isEmpty() && !packet.contains(QStringLiteral("condition")))
                    packet.insert(QStringLiteral("condition"), legacyCondition);
                if (routed && !packet.contains(QStringLiteral("route"))) {
                    QJsonObject route = legacyRoute;
                    const QString templateId = packet.value(QStringLiteral("templateId")).toString();
                    if (!templateId.isEmpty()) {
                        for (const QJsonValue& templateValue : model->value(
                                 QStringLiteral("templates")).toArray()) {
                            const QJsonObject packetTemplate = templateValue.toObject();
                            if (packetTemplate.value(QStringLiteral("id")).toString() != templateId)
                                continue;
                            const QJsonObject payload = packetTemplate.value(
                                QStringLiteral("payload")).toObject();
                            if (payload.contains(QStringLiteral("offsetBit"))) {
                                const qint64 offsetBits = payload.value(
                                    QStringLiteral("offsetBit")).toInteger(-1);
                                if (offsetBits < 0 || offsetBits % 8 != 0
                                    || offsetBits / 8 != legacyRoute.value(
                                        QStringLiteral("payloadStartByte")).toInteger())
                                    return fail(error, QStringLiteral(
                                        "PacketDefinition %1 的模板 payload 起点与旧 DecodeByteStarted 冲突。")
                                        .arg(packet.value(QStringLiteral("id")).toString()));
                                route.remove(QStringLiteral("payloadStartByte"));
                            }
                            break;
                        }
                    }
                    packet.insert(QStringLiteral("route"), route);
                }
                QJsonArray owners = packet.value(QStringLiteral("protocolSetSourceIds")).toArray();
                if (!requestedSource.isEmpty()) appendUnique(&owners, requestedSource);
                if (!owners.isEmpty()) packet.insert(QStringLiteral("protocolSetSourceIds"), owners);
                packets[packetIndex] = packet;

                QString bindingSource = requestedSource;
                if (bindingSource.isEmpty() && owners.size() == 1)
                    bindingSource = owners.first().toString();
                if (owners.size() > 1 && bindingSource.isEmpty())
                    return fail(error, QStringLiteral(
                        "遥测 %1 的旧 packet 来源不明确，不能绑定到多来源 packet。")
                        .arg(definition.id));
                appendUniqueBinding(&definition.packetBindings,
                    {packet.value(QStringLiteral("id")).toString(), bindingSource, {}});
            }
        }
    }
    QHash<QString, QString> remappedPacketIds;
    const QRegularExpression positionalPacketId(QStringLiteral("^packet_[0-9]+$"));
    for (int packetIndex = 0; packetIndex < packets.size(); ++packetIndex) {
        QJsonObject packet = packets.at(packetIndex).toObject();
        const QString oldId = packet.value(QStringLiteral("id")).toString().trimmed();
        if (oldId.isEmpty() || positionalPacketId.match(oldId).hasMatch()) {
            QStringList owners;
            for (const QJsonValue& value : packet.value(
                     QStringLiteral("protocolSetSourceIds")).toArray())
                owners.append(value.toString());
            owners.sort();
            const QString newId = TelemetryProtocolModel::stablePacketDefinitionId(packet, identity);
            packet.insert(QStringLiteral("id"), newId);
            if (!oldId.isEmpty() && oldId != newId) remappedPacketIds.insert(oldId, newId);
            packets[packetIndex] = packet;
        }
    }
    if (!remappedPacketIds.isEmpty()) {
        for (TelemetryDefinition& definition : *definitions)
            for (TelemetryPacketBinding& binding : definition.packetBindings)
                if (remappedPacketIds.contains(binding.packetId))
                    binding.packetId = remappedPacketIds.value(binding.packetId);
    }
    for (int definitionIndex = 0; definitionIndex < definitions->size(); ++definitionIndex) {
        if (!positionsFromLegacy.at(definitionIndex)) continue;
        TelemetryDefinition& definition = (*definitions)[definitionIndex];
        bool needsExplicitPositions = !positionSequenceMatchesDefinitionSpan(
            definition.positions, definition);
        QVector<Endianness> effectiveOrders;
        for (const TelemetryPacketBinding& binding : definition.packetBindings) {
            const auto packet = std::find_if(packets.cbegin(), packets.cend(),
                [&](const QJsonValue& value) {
                    return value.toObject().value(QStringLiteral("id")).toString()
                        == binding.packetId;
                });
            Endianness order = definition.payloadByteOrderOverride.value_or(definition.endianness);
            if (!definition.payloadByteOrderOverride.has_value() && packet != packets.cend()) {
                const QString packetOrder = packet->toObject().value(
                    QStringLiteral("byte_order")).toString(QStringLiteral("inherit"));
                if (packetOrder == QStringLiteral("little")) order = Endianness::LittleEndian;
                else if (packetOrder == QStringLiteral("big")) order = Endianness::BigEndian;
            }
            effectiveOrders.append(order);
        }
        if (effectiveOrders.isEmpty())
            effectiveOrders.append(definition.payloadByteOrderOverride.value_or(
                definition.endianness));
        for (Endianness order : std::as_const(effectiveOrders))
            needsExplicitPositions = needsExplicitPositions
                || positionSequenceNeedsExplicitStorage(definition.positions, definition, order);
        if (!needsExplicitPositions) definition.positions.clear();
    }
    const bool hasTemplates = !model->value(QStringLiteral("templates")).toArray().isEmpty();
    if (!packets.isEmpty() || hasTemplates) {
        model->insert(QStringLiteral("packets"), packets);
        if (model->value(QStringLiteral("schemaVersion")).toString().isEmpty())
            model->insert(QStringLiteral("schemaVersion"), QStringLiteral("1.0"));
        if (model->value(QStringLiteral("offsetBase")).toString().isEmpty())
            model->insert(QStringLiteral("offsetBase"), QStringLiteral("payload_start"));
    }
    if (error) error->clear();
    return true;
}
}

bool ProtocolJsonCodec::loadFromFile(const QString& filePath,
                                     QVector<TelemetryDefinition>* definitions,
                                     QString* error, QJsonObject* metadata)
{
    if (!definitions) {
        return fail(error, QStringLiteral("输出参数 definitions 为空。"));
    }
    definitions->clear();
    QFile file(filePath);
    if (!file.exists()) {
        return fail(error, QStringLiteral("文件不存在：%1").arg(filePath));
    }
    if (!file.open(QIODevice::ReadOnly)) {
        return fail(error, QStringLiteral("无法读取文件：%1").arg(file.errorString()));
    }

    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError) {
        return fail(error, QStringLiteral("文件不是合法 JSON（%1，偏移 %2）。")
                               .arg(parseError.errorString()).arg(parseError.offset));
    }
    if (!document.isObject()) {
        return fail(error, QStringLiteral("根节点必须是 JSON 对象。"));
    }
    return loadFromObject(document.object(), definitions, error, metadata);
}

bool ProtocolJsonCodec::loadFromObject(const QJsonObject& protocol,
                                       QVector<TelemetryDefinition>* definitions,
                                       QString* error, QJsonObject* metadata)
{
    if (!definitions) {
        return fail(error, QStringLiteral("输出参数 definitions 为空。"));
    }
    definitions->clear();
    QJsonObject expandedProtocol;
    if (!expandConditionReferences(protocol, &expandedProtocol, error)) return false;
    if (expandedProtocol.contains(QStringLiteral("telemetryModel")))
        expandedProtocol.insert(QStringLiteral("telemetryModel"), ProtocolDatagramFraming::normalizedModel(
            expandedProtocol.value(QStringLiteral("telemetryModel")).toObject()));
    const QJsonObject& root = expandedProtocol;
    QString modelError;
    if (!TelemetryProtocolModel::validate(root, &modelError))
        return fail(error, modelError);
    const QString documentType = root.value(QStringLiteral("documentType"))
        .toString().trimmed();
    if (documentType == QStringLiteral("vtm.protocol-set")) {
        const QString schemaVersion = root.value(QStringLiteral("schemaVersion"))
            .toString();
        if (schemaVersion != QStringLiteral("1.0")) {
            return fail(error, QStringLiteral("Protocol Set schemaVersion 必须为 1.0。"));
        }
        const QString setName = root.value(QStringLiteral("protocolSetName"))
            .toString().trimmed();
        const QString setId = root.value(QStringLiteral("protocolSetId"))
            .toString().trimmed();
        if (setName.isEmpty() || setId.isEmpty()) {
            return fail(error, QStringLiteral(
                "Protocol Set 的 protocolSetId/protocolSetName 不能为空。"));
        }
        if (!root.value(QStringLiteral("sources")).isArray()) {
            return fail(error, QStringLiteral("Protocol Set 缺少 sources 数组。"));
        }

        struct ProtocolSetDefinitions {
            QString sourceId;
            QString groupName;
            QString displayName;
            QString originalFilename;
            QString nameSpace;
            QString channel;
            QJsonObject originalTelemetryModel;
            QJsonObject telemetryModel;
            QVector<TelemetryDefinition> definitions;
            QJsonArray telemetryIdMappings;
            QJsonArray packetIdMappings;
            QJsonArray templateIdMappings;
        };
        QVector<ProtocolSetDefinitions> parsedSources;
        QSet<QString> sourceIds;
        const QJsonArray sources = root.value(QStringLiteral("sources")).toArray();
        if (sources.isEmpty())
            return fail(error, QStringLiteral(
                "Protocol Set 尚无来源；空集可以保存编辑，但不能作为解码协议加载。"));
        for (int sourceIndex = 0; sourceIndex < sources.size(); ++sourceIndex) {
            if (!sources.at(sourceIndex).isObject()) {
                return fail(error, QStringLiteral("Protocol Set 第 %1 个来源必须是对象。")
                                       .arg(sourceIndex + 1));
            }
            const QJsonObject source = sources.at(sourceIndex).toObject();
            const QString sourceId = source.value(QStringLiteral("sourceId"))
                .toString().trimmed();
            const QString groupName = source.value(QStringLiteral("groupName"))
                .toString().trimmed();
            const QString originalFilename = source.value(QStringLiteral("originalFilename"))
                .toString().trimmed();
            if (sourceId.isEmpty() || groupName.isEmpty() || originalFilename.isEmpty()
                || !source.value(QStringLiteral("protocol")).isObject()) {
                return fail(error, QStringLiteral(
                    "Protocol Set 来源 %1 缺少 sourceId、groupName、originalFilename 或 protocol。")
                                       .arg(sourceIndex + 1));
            }
            if (sourceIds.contains(sourceId)) {
                return fail(error, QStringLiteral("Protocol Set 来源 ID“%1”重复。")
                                       .arg(sourceId));
            }
            sourceIds.insert(sourceId);
            QString channel = source.value(QStringLiteral("channel"))
                .toString(QStringLiteral("unbound")).trimmed().toLower();
            if (channel.isEmpty()) channel = QStringLiteral("unbound");
            if (channel != QStringLiteral("onboard")
                && channel != QStringLiteral("dynamics")
                && channel != QStringLiteral("unbound")) {
                return fail(error, QStringLiteral(
                    "Protocol Set 来源“%1”的 channel 必须为 onboard、dynamics 或 unbound。")
                                .arg(sourceId));
            }
            const QJsonObject embedded = source.value(QStringLiteral("protocol")).toObject();
            if (embedded.value(QStringLiteral("documentType")).toString()
                    == QStringLiteral("vtm.protocol-set")) {
                return fail(error, QStringLiteral("Protocol Set 不允许嵌套另一个 Protocol Set。"));
            }
            QVector<TelemetryDefinition> sourceDefinitions;
            QJsonObject sourceMetadata;
            QString sourceError;
            if (!loadFromObject(embedded, &sourceDefinitions, &sourceError, &sourceMetadata)) {
                return fail(error, QStringLiteral("Protocol Set 来源“%1”无效：%2")
                                       .arg(groupName, sourceError));
            }
            const QString nameSpace = sourceNamespace(channel, sourceId);
            const QString displayName = QStringLiteral("%1（%2）")
                .arg(groupName, originalFilename);
            const QJsonObject sourceModel = TelemetryProtocolModel::withStablePacketDefinitionIds(
                sourceMetadata.value(QStringLiteral("telemetryModel")).toObject(),
                stableProtocolIdentity(sourceMetadata));
            parsedSources.append({sourceId, groupName, displayName, originalFilename,
                                  nameSpace, channel, sourceModel, sourceModel,
                                  std::move(sourceDefinitions), {}, {}, {}});
        }
        QHash<QString, QSet<QString>> ownersById;
        QHash<QString, bool> sourceHasFormalRoutes;
        QHash<QString, QHash<QString, QSet<QString>>> semanticIdentitiesBySourceAndId;
        QHash<QString, QSet<QString>> templateOwners;
        QHash<QString, QSet<QString>> packetOwners;
        for (const ProtocolSetDefinitions& source : std::as_const(parsedSources)) {
            bool formal = !source.telemetryModel.value(QStringLiteral("packets")).toArray().isEmpty();
            if (!formal) {
                formal = std::any_of(source.definitions.cbegin(), source.definitions.cend(),
                    [](const TelemetryDefinition& definition) {
                        return std::any_of(definition.packetBindings.cbegin(),
                            definition.packetBindings.cend(),
                            [](const TelemetryPacketBinding& binding) {
                                return bool(binding.resolvedPacket);
                            });
                    });
            }
            sourceHasFormalRoutes.insert(source.sourceId, formal);
            for (const auto& definition : source.definitions) {
                ownersById[definition.id].insert(source.sourceId);
                const auto semanticIdentity = runtimeSemanticIdentity(definition);
                semanticIdentitiesBySourceAndId[definition.id][source.sourceId]
                    .insert(QString::fromUtf8(QJsonDocument(semanticIdentity).toJson(QJsonDocument::Compact)));
            }
            for (const auto& value : source.telemetryModel.value(QStringLiteral("templates")).toArray())
                templateOwners[value.toObject().value(QStringLiteral("id")).toString()]
                    .insert(source.sourceId);
            for (const auto& value : source.telemetryModel.value(QStringLiteral("packets")).toArray())
                packetOwners[value.toObject().value(QStringLiteral("id")).toString()]
                    .insert(source.sourceId);
        }
        QSet<QString> reservedTemplates;
        QSet<QString> reservedPackets;
        for (const auto& source : std::as_const(parsedSources)) {
            for (const auto& value : source.telemetryModel.value(QStringLiteral("templates")).toArray())
                reservedTemplates.insert(value.toObject().value(QStringLiteral("id")).toString());
            for (const auto& value : source.telemetryModel.value(QStringLiteral("packets")).toArray())
                reservedPackets.insert(value.toObject().value(QStringLiteral("id")).toString());
        }
        QSet<QString> usedTemplates;
        QSet<QString> usedPackets;
        for (ProtocolSetDefinitions& source : parsedSources) {
            QHash<QString, QString> templateIds;
            QHash<QString, QString> packetIds;
            for (const auto& value : source.telemetryModel.value(QStringLiteral("templates")).toArray()) {
                const QString original = value.toObject().value(QStringLiteral("id")).toString();
                if (templateOwners.value(original).size() < 2) continue;
                QString runtime = sourceRuntimeModelId(source.sourceId, QStringLiteral("template"), original);
                int suffix = 1;
                while (reservedTemplates.contains(runtime) || usedTemplates.contains(runtime))
                    runtime = sourceRuntimeModelId(source.sourceId, QStringLiteral("template"),
                        original + QLatin1Char('_') + QString::number(++suffix));
                templateIds.insert(original, runtime);
                usedTemplates.insert(runtime);
                source.templateIdMappings.append(QJsonObject{
                    {QStringLiteral("originalId"), original},
                    {QStringLiteral("runtimeId"), runtime}});
            }
            for (const auto& value : source.telemetryModel.value(QStringLiteral("packets")).toArray()) {
                const QString original = value.toObject().value(QStringLiteral("id")).toString();
                if (packetOwners.value(original).size() < 2) continue;
                QString runtime = sourceRuntimeModelId(source.sourceId, QStringLiteral("packet"), original);
                int suffix = 1;
                while (reservedPackets.contains(runtime) || usedPackets.contains(runtime))
                    runtime = sourceRuntimeModelId(source.sourceId, QStringLiteral("packet"),
                        original + QLatin1Char('_') + QString::number(++suffix));
                packetIds.insert(original, runtime);
                usedPackets.insert(runtime);
                source.packetIdMappings.append(QJsonObject{
                    {QStringLiteral("originalId"), original},
                    {QStringLiteral("runtimeId"), runtime}});
            }
            remapPacketModelIds(&source.telemetryModel, templateIds, packetIds);
            for (auto& definition : source.definitions)
                for (auto& binding : definition.packetBindings)
                    if (packetIds.contains(binding.packetId))
                        binding.packetId = packetIds.value(binding.packetId);

            QHash<QString, QString> telemetryIds;
            QSet<QString> occupiedTelemetryIds;
            for (const ProtocolSetDefinitions& candidateSource : std::as_const(parsedSources))
                for (const TelemetryDefinition& definition : candidateSource.definitions)
                    occupiedTelemetryIds.insert(definition.id);
            for (const auto& definition : source.definitions) {
                const auto owners = ownersById.value(definition.id);
                if (owners.size() < 2)
                    continue;
                bool allOwnersHaveRoutes = true;
                bool semanticConflict = false;
                const auto semanticIdentity = QString::fromUtf8(
                    QJsonDocument(runtimeSemanticIdentity(definition)).toJson(QJsonDocument::Compact));
                for (const QString& owner : owners) {
                    allOwnersHaveRoutes = allOwnersHaveRoutes && sourceHasFormalRoutes.value(owner);
                    for (const QString& ownerIdentity : semanticIdentitiesBySourceAndId.value(definition.id).value(owner))
                        semanticConflict = semanticConflict || ownerIdentity != semanticIdentity;
                }
                // Preserve legacy merging of equivalent unrouted definitions.
                // Distinct definitions with the same ID need a source-local
                // runtime ID even when their protocols have no packet routes.
                if (!allOwnersHaveRoutes && !semanticConflict)
                    continue;
                QString runtime = sourceRuntimeId(source.sourceId, definition.id);
                int suffix = 1;
                while (occupiedTelemetryIds.contains(runtime))
                    runtime = sourceRuntimeId(source.sourceId,
                        definition.id + QLatin1Char('_') + QString::number(++suffix));
                telemetryIds.insert(definition.id, runtime);
                occupiedTelemetryIds.insert(runtime);
            }
            for (const auto& definition : source.definitions) {
                if (telemetryIds.contains(definition.id))
                    source.telemetryIdMappings.append(QJsonObject{
                        {QStringLiteral("originalId"), definition.id},
                        {QStringLiteral("runtimeId"), telemetryIds.value(definition.id)}});
            }
            remapSourceDefinitions(&source.definitions, source.sourceId, telemetryIds);
            source.telemetryModel = remapSourceConditions(source.telemetryModel, telemetryIds);
        }
        QVector<TelemetryDefinition> merged;
        QHash<QString, int> mergedIndexById;
        QHash<QString, QJsonObject> identityById;
        QHash<QString, QString> sourceById;
        for (ProtocolSetDefinitions& source : parsedSources) {
            QHash<QString, QString> originalIdByRuntimeId;
            for (const QJsonValue& mapping : source.telemetryIdMappings) {
                const QJsonObject entry = mapping.toObject();
                originalIdByRuntimeId.insert(entry.value(QStringLiteral("runtimeId")).toString(),
                                             entry.value(QStringLiteral("originalId")).toString());
            }
            for (TelemetryDefinition& definition : source.definitions) {
                const QString runtimeId = definition.id;
                const QString originalId = originalIdByRuntimeId.value(runtimeId, runtimeId);
                const QString slashId = source.nameSpace + QLatin1Char('/') + originalId;
                const QString dotId = dotQualifiedId(source.nameSpace, originalId);
                if (!definition.aliases.contains(slashId)) definition.aliases.append(slashId);
                if (!definition.aliases.contains(dotId)) definition.aliases.append(dotId);
                if (source.channel == QStringLiteral("onboard")
                    || source.channel == QStringLiteral("dynamics")) {
                    const QString legacySlashId = source.channel + QLatin1Char('/') + originalId;
                    const QString legacyDotId = source.channel + QLatin1Char('.') + originalId;
                    if (!definition.aliases.contains(legacySlashId))
                        definition.aliases.append(legacySlashId);
                    if (!definition.aliases.contains(legacyDotId))
                        definition.aliases.append(legacyDotId);
                }
                if (!definition.sourceIds.contains(source.sourceId))
                    definition.sourceIds.append(source.sourceId);
                for (TelemetryPacketBinding& binding : definition.packetBindings)
                    if (binding.sourceId.isEmpty()) binding.sourceId = source.sourceId;
                const auto existing = mergedIndexById.constFind(runtimeId);
                if (existing == mergedIndexById.cend()) {
                    mergedIndexById.insert(runtimeId, merged.size());
                    sourceById.insert(runtimeId, source.displayName);
                    merged.push_back(std::move(definition));
                    continue;
                }
                // Most Protocol Sets contain disjoint source namespaces. Do
                // not serialize every unique definition just to prepare a
                // duplicate-definition comparison that will never happen.
                // Build the semantic identity only on the first actual ID
                // collision; the conflict/equivalence rules remain exactly
                // the same for duplicate IDs.
                const QJsonObject identity = runtimeSemanticIdentity(definition);
                if (!identityById.contains(runtimeId))
                    identityById.insert(runtimeId,
                        runtimeSemanticIdentity(merged.at(existing.value())));
                if (identityById.value(runtimeId) != identity) {
                    return fail(error, QStringLiteral(
                        "Protocol Set 遥测 ID“%1”在来源“%2”和“%3”中的定义不同（%4）。")
                            .arg(originalId, sourceById.value(runtimeId), source.displayName,
                                 semanticDifferenceSummary(identityById.value(runtimeId), identity)));
                }
                TelemetryDefinition& retained = merged[existing.value()];
                for (const QString& alias : std::as_const(definition.aliases))
                    if (!retained.aliases.contains(alias)) retained.aliases.append(alias);
                for (const QString& sourceId : std::as_const(definition.sourceIds))
                    if (!retained.sourceIds.contains(sourceId)) retained.sourceIds.append(sourceId);
                for (const TelemetryPacketBinding& binding : definition.packetBindings) {
                    const bool exists = std::any_of(retained.packetBindings.cbegin(),
                        retained.packetBindings.cend(), [&](const TelemetryPacketBinding& current) {
                            return current.packetId == binding.packetId
                                && current.sourceId == binding.sourceId;
                        });
                    if (!exists) retained.packetBindings.append(binding);
                }
            }
        }
        QJsonObject mergedModel{{QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
                                {QStringLiteral("offsetBase"), QStringLiteral("payload_start")}};
        QJsonArray mergedTemplates;
        QJsonArray mergedPackets;
        QHash<QString, QJsonObject> templateById;
        QHash<QString, QJsonObject> packetById;
        QHash<QString, int> packetIndexById;
        QJsonObject mergedFraming{{QStringLiteral("lengthPrefix16"),false},{QStringLiteral("markerLength32"),false},{QStringLiteral("concatenatedPackets"),false},{QStringLiteral("trailingZeroPaddingBytes"),0}};
        for (const ProtocolSetDefinitions& source : std::as_const(parsedSources)) {
            const auto framing=ProtocolDatagramFraming::normalizedModel(source.telemetryModel)
                .value(QStringLiteral("datagramFraming")).toObject();
            for(const auto& key:{QStringLiteral("lengthPrefix16"),QStringLiteral("markerLength32"),QStringLiteral("concatenatedPackets")})
                mergedFraming.insert(key,mergedFraming.value(key).toBool()||framing.value(key).toBool());
            mergedFraming.insert(QStringLiteral("trailingZeroPaddingBytes"),qMax(
                mergedFraming.value(QStringLiteral("trailingZeroPaddingBytes")).toInt(),
                framing.value(QStringLiteral("trailingZeroPaddingBytes")).toInt()));
            for (const QJsonValue& value : source.telemetryModel.value(
                     QStringLiteral("templates")).toArray()) {
                const QJsonObject item = value.toObject();
                const QString id = item.value(QStringLiteral("id")).toString();
                if (id.isEmpty()) continue;
                if (templateById.contains(id) && templateById.value(id) != item)
                    return fail(error, QStringLiteral(
                        "Protocol Set PacketTemplate ID“%1”内容冲突。" ).arg(id));
                if (!templateById.contains(id)) {
                    templateById.insert(id, item);
                    mergedTemplates.append(item);
                }
            }
            for (const QJsonValue& value : source.telemetryModel.value(
                     QStringLiteral("packets")).toArray()) {
                QJsonObject item = value.toObject();
                const QString id = item.value(QStringLiteral("id")).toString();
                if (id.isEmpty()) continue;
                item.insert(QStringLiteral("protocolSetSourceIds"),
                            QJsonArray{source.sourceId});
                if (packetById.contains(id)
                    && packetDefinitionForComparison(packetById.value(id))
                        != packetDefinitionForComparison(item))
                    return fail(error, QStringLiteral(
                        "Protocol Set PacketDefinition ID“%1”内容冲突。" ).arg(id));
                if (packetById.contains(id)) {
                    QJsonObject retained = packetById.value(id);
                    QJsonArray owners = retained.value(
                        QStringLiteral("protocolSetSourceIds")).toArray();
                    appendUnique(&owners, source.sourceId);
                    retained.insert(QStringLiteral("protocolSetSourceIds"), owners);
                    packetById.insert(id, retained);
                    mergedPackets[packetIndexById.value(id)] = retained;
                } else {
                    packetById.insert(id, item);
                    packetIndexById.insert(id, mergedPackets.size());
                    mergedPackets.append(item);
                }
            }
        }
        if (!mergedTemplates.isEmpty() || !mergedPackets.isEmpty()) {
            mergedModel.insert(QStringLiteral("datagramFraming"), mergedFraming);
            mergedModel.insert(QStringLiteral("templates"), mergedTemplates);
            mergedModel.insert(QStringLiteral("packets"), mergedPackets);
            if (!TelemetryProtocolModel::resolvePacketBindings(&merged, mergedModel, error))
                return false;
        } else if (std::any_of(merged.cbegin(), merged.cend(),
                       [](const TelemetryDefinition& definition) {
                           return !definition.packetBindings.isEmpty();
                       })) {
            return fail(error, QStringLiteral("Protocol Set 遥测绑定缺少 PacketDefinition。"));
        }
        *definitions = std::move(merged);
        if (metadata) {
            *metadata = root;
            metadata->remove(QStringLiteral("sources"));
            QJsonArray protocolSources;
            for (const ProtocolSetDefinitions& source : std::as_const(parsedSources)) {
                protocolSources.append(QJsonObject{
                    {QStringLiteral("sourceId"), source.sourceId},
                    {QStringLiteral("displayName"), source.displayName},
                    {QStringLiteral("groupName"), source.groupName},
                    {QStringLiteral("originalFilename"), source.originalFilename},
                    {QStringLiteral("channel"), source.channel},
                    {QStringLiteral("telemetryModel"), source.telemetryModel},
                    {QStringLiteral("originalTelemetryModel"), source.originalTelemetryModel},
                    {QStringLiteral("telemetryIds"), source.telemetryIdMappings},
                    {QStringLiteral("packetIds"), source.packetIdMappings},
                    {QStringLiteral("templateIds"), source.templateIdMappings}});
            }
            metadata->insert(QStringLiteral("protocolSources"), protocolSources);
            metadata->insert(QStringLiteral("protocolName"), setName);
            metadata->insert(QStringLiteral("protocolId"), setId);
            metadata->insert(QStringLiteral("protocolVersion"), schemaVersion);
            metadata->insert(QStringLiteral("protocolDocumentType"), documentType);
            if (!mergedTemplates.isEmpty() || !mergedPackets.isEmpty())
                metadata->insert(QStringLiteral("telemetryModel"), mergedModel);
            else metadata->remove(QStringLiteral("telemetryModel"));
            metadata->remove(QStringLiteral("legacyDatabase"));
        }
        if (error) error->clear();
        return true;
    }
    if (!documentType.isEmpty()
        && documentType != QStringLiteral("vtm.telemetry-protocol")) {
        return fail(error, QStringLiteral("无法识别的协议 documentType：%1")
                               .arg(documentType));
    }
    const QString schemaVersion = root.value(QStringLiteral("schemaVersion")).toString();
    if (schemaVersion != QStringLiteral("1.0") && schemaVersion != QStringLiteral("2.0")) {
        return fail(error, QStringLiteral("schemaVersion 必须为 1.0 或 2.0。"));
    }
    if (root.value(QStringLiteral("protocolName")).toString().trimmed().isEmpty()) {
        return fail(error, QStringLiteral("protocolName 不能为空。"));
    }
    if (!root.contains(QStringLiteral("telemetry"))) {
        return fail(error, QStringLiteral("缺少 telemetry 数组。"));
    }
    if (!root.value(QStringLiteral("telemetry")).isArray()) {
        return fail(error, QStringLiteral("telemetry 节点必须是数组。"));
    }

    if (root.contains("edsByteOffset")) {
        const int offset = root.value("edsByteOffset").toInt(65536);
        if (offset < -65535 || offset > 65535)
            return fail(error, QStringLiteral("EDS 报文偏置须为 −65535 到 65535 之间的整数字节数。"));
    }
    const QJsonArray array = root.value(QStringLiteral("telemetry")).toArray();
    QVector<TelemetryDefinition> parsed;
    parsed.reserve(array.size());
    QVector<QJsonObject> legacyRows;
    legacyRows.reserve(array.size());
    QSet<QString> ids;
    QHash<QString, QString> legacySubsystemGroups;
    for (int i = 0; i < array.size(); ++i) {
        if (!array.at(i).isObject()) {
            return fail(error, QStringLiteral("第 %1 个遥测定义必须是对象。").arg(i + 1));
        }
        QJsonObject item = array.at(i).toObject();
        // Explicit native conversions have priority over interchange text.
        // Importing uncompiled numeric Func codes must never imply identity.
        if (!item.contains("conversion") && !item.contains("scale") && !item.contains("formula")
            && !item.contains("unsupportedConversion") && !item.contains("signTelemetryId")
            && (item.contains("sourceFunction") || item.contains("sourceCoefficient"))) {
            QString issue;
            if (!LegacyConversion::apply(&item, &issue))
                return fail(error, QStringLiteral("遥测 %1：%2").arg(item.value("id").toString(), issue));
        }
        QJsonObject legacy;
        const QJsonValue legacyValue = item.value(QStringLiteral("legacy"));
        if (!legacyValue.isUndefined() && !legacyValue.isObject())
            return fail(error, QStringLiteral("第 %1 个遥测定义的 legacy 必须是对象。")
                               .arg(i + 1));
        legacy = legacyValue.toObject();
        TelemetryDefinition definition;
        definition.id = item.value(QStringLiteral("id")).toString().trimmed();
        definition.name = item.value(QStringLiteral("name")).toString().trimmed();
        const QJsonValue aliasesValue = item.value(QStringLiteral("aliases"));
        if (!aliasesValue.isUndefined()) {
            if (!aliasesValue.isArray()) {
                return fail(error, QStringLiteral("第 %1 个遥测定义的 aliases 必须是字符串数组。")
                                       .arg(i + 1));
            }
            for (const QJsonValue& alias : aliasesValue.toArray()) {
                if (!alias.isString()) {
                    return fail(error, QStringLiteral("第 %1 个遥测定义的 aliases 必须是字符串数组。")
                                           .arg(i + 1));
                }
                const QString text = alias.toString().trimmed();
                if (!text.isEmpty()) definition.aliases.append(text);
            }
        }
        const QString originalSubsystem = item.value(QStringLiteral("subsystem"))
            .toString().trimmed();
        definition.subsystem = originalSubsystem;
        const QJsonValue sourceIdsValue = item.value(QStringLiteral("sourceIds"));
        if (!sourceIdsValue.isUndefined() && !sourceIdsValue.isArray())
            return fail(error, QStringLiteral("遥测 %1 的 sourceIds 必须是字符串数组。")
                               .arg(definition.id));
        for (const QJsonValue& sourceIdValue : sourceIdsValue.toArray()) {
            if (!sourceIdValue.isString() || sourceIdValue.toString().trimmed().isEmpty())
                return fail(error, QStringLiteral("遥测 %1 的 sourceIds 必须包含非空字符串。")
                                   .arg(definition.id));
            const QString sourceId = sourceIdValue.toString().trimmed();
            if (!definition.sourceIds.contains(sourceId))
                definition.sourceIds.append(sourceId);
        }
        definition.description = item.value(QStringLiteral("description")).toString();
        definition.notes = item.value(QStringLiteral("notes")).toString();
        const QString oldNotes = legacy.value(QStringLiteral("notes")).toString();
        const QString oldNote = legacy.value(QStringLiteral("note")).toString();
        if (!oldNotes.isEmpty() && !oldNote.isEmpty() && oldNotes != oldNote)
            return fail(error, QStringLiteral("遥测 %1 的旧 notes/note 内容冲突。")
                               .arg(definition.id));
        const QString legacyNotes = oldNotes.isEmpty() ? oldNote : oldNotes;
        if (!definition.notes.isEmpty() && !legacyNotes.isEmpty()
            && definition.notes != legacyNotes)
            return fail(error, QStringLiteral("遥测 %1 的 notes 与旧字段冲突。")
                               .arg(definition.id));
        if (definition.notes.isEmpty()) definition.notes = legacyNotes;
        definition.originalId = item.value(QStringLiteral("originalId")).toString().trimmed();
        if (definition.originalId.isEmpty())
            definition.originalId = legacy.value(QStringLiteral("ProtocolSetOriginalId"))
                .toString().trimmed();
        if (definition.originalId == definition.id) definition.originalId.clear();
        definition.unit = item.value(QStringLiteral("unit")).toString();
        definition.normalRange = item.value(QStringLiteral("normalRange")).toString();
        definition.displayType = item.value(QStringLiteral("displayType")).toString();
        definition.sourceFunction = item.value(QStringLiteral("sourceFunction")).toString();
        definition.sourceCoefficient = item.value(QStringLiteral("sourceCoefficient")).toString();
        definition.satelliteAttributes = item.value(QStringLiteral("satelliteAttributes")).toObject();
        if (definition.id.isEmpty()) {
            return fail(error, QStringLiteral("第 %1 个遥测定义的 id 为空。").arg(i + 1));
        }
        if (ids.contains(definition.id)) {
            return fail(error, QStringLiteral("遥测 ID“%1”重复。").arg(definition.id));
        }
        if (definition.name.isEmpty()) {
            return fail(error, QStringLiteral("第 %1 个遥测定义的 name 为空。").arg(i + 1));
        }
        if (definition.subsystem.isEmpty()) {
            definition.subsystem = QStringLiteral("未分类");
        }
        QString typeText = item.value(QStringLiteral("dataType")).toString();
        if (typeText.isEmpty()) typeText = item.value(QStringLiteral("data_type")).toString();
        if (!dataTypeFromString(typeText, &definition.dataType)) {
            return fail(error, QStringLiteral("第 %1 个遥测定义的 dataType“%2”无法识别。")
                                   .arg(i + 1).arg(typeText));
        }
        const TelemetryDataType inputJsonDataType = definition.dataType;
        const QJsonValue semanticValue = item.value(QStringLiteral("semanticType"));
        if (!semanticValue.isUndefined()) {
            if (!semanticValue.isString()
                || !semanticTypeFromName(semanticValue.toString(), &definition.semanticType))
                return fail(error, QStringLiteral("遥测 %1 的 semanticType 无效。")
                                   .arg(definition.id));
        } else if (definition.dataType == TelemetryDataType::Enum) {
            definition.semanticType = TelemetrySemanticType::Enum;
        } else if (definition.dataType == TelemetryDataType::BitField) {
            definition.semanticType = TelemetrySemanticType::BitField;
        } else {
            const QString compatibilityType = legacy.value(
                QStringLiteral("compatibilityDataType")).toString();
            if (compatibilityType == QStringLiteral("Enum"))
                definition.semanticType = TelemetrySemanticType::Enum;
            else if (compatibilityType == QStringLiteral("BitField"))
                definition.semanticType = TelemetrySemanticType::BitField;
            else if (item.value(QStringLiteral("enumMapping")).toObject().size() > 0)
                definition.semanticType = TelemetrySemanticType::Enum;
        }
        const QString compatibilityType = legacy.value(
            QStringLiteral("compatibilityDataType")).toString();
        const bool semanticConflict =
            (compatibilityType == QStringLiteral("Enum")
                && definition.semanticType != TelemetrySemanticType::Enum)
            || (compatibilityType == QStringLiteral("BitField")
                && definition.semanticType != TelemetrySemanticType::BitField)
            || (definition.dataType == TelemetryDataType::Enum
                && definition.semanticType != TelemetrySemanticType::Enum)
            || (definition.dataType == TelemetryDataType::BitField
                && definition.semanticType != TelemetrySemanticType::BitField);
        if (semanticConflict)
            return fail(error, QStringLiteral("遥测 %1 的 semanticType 与旧类型标记冲突。")
                               .arg(definition.id));

        QJsonObject conversion;
        const QJsonValue conversionValue = item.value(QStringLiteral("conversion"));
        if (!conversionValue.isUndefined() && !conversionValue.isObject())
            return fail(error, QStringLiteral("遥测 %1 的 conversion 必须是对象。").arg(definition.id));
        conversion = conversionValue.toObject();
        for (auto it = conversion.begin(); it != conversion.end(); ++it) {
            if (!QSet<QString>{QStringLiteral("scale"), QStringLiteral("bias"),
                    QStringLiteral("outputType"), QStringLiteral("formula")}.contains(it.key()))
                return fail(error, QStringLiteral("遥测 %1 的 conversion 含未知字段“%2”。")
                                   .arg(definition.id, it.key()));
        }
        for (const auto& field : {qMakePair(QStringLiteral("scale"), QStringLiteral("scale")),
                                  qMakePair(QStringLiteral("bias"), QStringLiteral("bias")),
                                  qMakePair(QStringLiteral("formula"), QStringLiteral("formula"))}) {
            const QJsonValue canonical = conversion.value(field.first);
            const QJsonValue old = item.value(field.second);
            if (!canonical.isUndefined() && !old.isUndefined() && canonical != old)
                return fail(error, QStringLiteral("遥测 %1 的 conversion.%2 与旧顶层字段冲突。")
                                   .arg(definition.id, field.first));
            if (canonical.isUndefined() && !old.isUndefined())
                conversion.insert(field.first, old);
        }
        const QJsonValue oldEngineeringType = item.value(QStringLiteral("engineeringType"));
        const QJsonValue conversionOutputType = conversion.value(QStringLiteral("outputType"));
        if (!conversionOutputType.isUndefined() && !oldEngineeringType.isUndefined()
            && conversionOutputType != oldEngineeringType)
            return fail(error, QStringLiteral("遥测 %1 的 conversion.outputType 与旧 engineeringType 冲突。")
                               .arg(definition.id));
        if (conversionOutputType.isUndefined() && !oldEngineeringType.isUndefined())
            conversion.insert(QStringLiteral("outputType"), oldEngineeringType);
        const QJsonValue outputType = conversion.value(QStringLiteral("outputType"));
        if (!outputType.isUndefined()) {
            TelemetryDataType engineeringType = TelemetryDataType::Float64;
            if (!outputType.isString()
                || !dataTypeFromString(outputType.toString(), &engineeringType))
                return fail(error, QStringLiteral("遥测 %1 的 conversion.outputType 无法识别。")
                                   .arg(definition.id));
            if (engineeringType != definition.dataType)
                definition.engineeringType = engineeringType;
        }
        const QJsonValue scaleValue = conversion.value(QStringLiteral("scale"));
        if (scaleValue.isNull()) {
            definition.scale.reset();
        } else {
            double scale = 1.0;
            if (!readNumber(conversion, "scale", 1.0, &scale, i, error)) return false;
            definition.scale = scale;
        }
        if (!readNumber(conversion, "bias", 0.0, &definition.bias, i, error)) {
            return false;
        }
        const QJsonValue writableValue = item.value(QStringLiteral("writable"));
        if (!writableValue.isUndefined() && !writableValue.isBool()) {
            return fail(error, QStringLiteral("第 %1 个遥测定义的 writable 必须是布尔值。")
                                   .arg(i + 1));
        }
        definition.writable = writableValue.toBool(false);
        qint64 integerValue = 0;
        if (!readInteger(item, "sourceOrder", 0, &integerValue, i, error)) return false;
        definition.sourceOrder = static_cast<int>(integerValue);
        definition.sourceDocument = item.value(QStringLiteral("sourceDocument")).toString();
        if (definition.sourceDocument.isEmpty())
            definition.sourceDocument = legacy.value(QStringLiteral("SourceFile")).toString();
        if (!readInteger(item, "sourceTableIndex", -1, &integerValue, i, error)) return false;
        definition.sourceTableIndex = static_cast<int>(integerValue);
        if (!readInteger(item, "sourceRowIndex", -1, &integerValue, i, error)) return false;
        definition.sourceRowIndex = static_cast<int>(integerValue);
        definition.sourceSymbol = item.value(QStringLiteral("sourceSymbol")).toString();
        if (definition.sourceSymbol.isEmpty())
            definition.sourceSymbol = legacy.value(QStringLiteral("Code"))
                .toString(legacy.value(QStringLiteral("ParaCode")).toString()).trimmed();
        if (definition.sourceSymbol.isEmpty()) definition.sourceSymbol = definition.id;
        if (!readInteger(item, "streamPosition", -1, &definition.streamPosition, i, error)
            || !readInteger(item, "declaredLength", -1, &definition.declaredLength, i, error)) {
            return false;
        }
        if (!readPositions(item.value(QStringLiteral("positions")), &definition.positions,
                           definition.id, error)) return false;
        if (!readPacketBindings(item.value(QStringLiteral("packetBindings")),
                                &definition.packetBindings, definition.id, error)) return false;
        if (!readInteger(item, "streamBit", 7, &integerValue, i, error)) return false;
        definition.streamBit = static_cast<int>(integerValue);
        definition.positionRule = item.value(QStringLiteral("positionRule")).toString();
        if (!readInteger(item, "elementCount", 1, &integerValue, i, error)) return false;
        definition.elementCount = static_cast<int>(integerValue);
        if (!readInteger(item, "elementLength", -1, &definition.elementLength, i, error)) {
            return false;
        }
        if (!readStringMap(item.value(QStringLiteral("enumMapping")), &definition.enumMapping,
                           QStringLiteral("enumMapping"), i, error)) return false;
        QMap<qint64, QString> bitMapping;
        if (!readStringMap(item.value(QStringLiteral("bitMapping")), &bitMapping,
                           QStringLiteral("bitMapping"), i, error)) return false;
        for (auto it = bitMapping.constBegin(); it != bitMapping.constEnd(); ++it) {
            definition.bitMapping.insert(static_cast<int>(it.key()), it.value());
        }
        definition.sourceFieldId = item.value(QStringLiteral("sourceFieldId")).toString();
        definition.sourceFieldName = item.value(QStringLiteral("sourceFieldName")).toString();
        definition.isDerivedBitField = item.value(QStringLiteral("isDerivedBitField")).toBool(false);
        definition.bitFieldSigned = item.value(QStringLiteral("bitFieldSigned")).toBool(false);
        const QString legacyInputType = legacy.value(QStringLiteral("InputType")).toString().trimmed();
        definition.bitFieldSigned = definition.bitFieldSigned
            || legacyInputType == QStringLiteral("补码整数")
            || legacyInputType.startsWith(QStringLiteral("Int"), Qt::CaseInsensitive);
        definition.signTelemetryId = item.value(QStringLiteral("signTelemetryId")).toString();
        if (!readInteger(item, "bitLsb", 0, &integerValue, i, error)) return false;
        definition.bitLsb = static_cast<int>(integerValue);
        if (!readInteger(item, "bitWidth", 0, &integerValue, i, error)) return false;
        definition.bitWidth = static_cast<int>(integerValue);
        const QJsonValue rawFloatPaddingMode = item.value(
            QStringLiteral("rawFloatPaddingMode"));
        if (!rawFloatPaddingMode.isUndefined() && !rawFloatPaddingMode.isString())
            return fail(error, QStringLiteral("遥测 %1 的 rawFloatPaddingMode 必须是字符串。")
                               .arg(definition.id));
        definition.rawFloatPaddingMode = rawFloatPaddingMode.toString();
        if (!legacyInputType.isEmpty()) {
            TelemetryDataType rawType = definition.dataType;
            if (!rawDataTypeFromDisplayName(legacyInputType, definition.dataType,
                                            definition.bitWidth, definition.declaredLength,
                                            &rawType))
                return fail(error, QStringLiteral("遥测 %1 的旧 InputType 无法规范化：%2")
                                   .arg(definition.id, legacyInputType));
            if (rawType != definition.dataType) {
                if (definition.engineeringType.has_value()
                    && *definition.engineeringType != inputJsonDataType)
                    return fail(error, QStringLiteral(
                        "遥测 %1 的旧 InputType 与 conversion.outputType 冲突。")
                        .arg(definition.id));
                if (!definition.engineeringType.has_value()
                    && inputJsonDataType != rawType
                    && inputJsonDataType != TelemetryDataType::Enum
                    && inputJsonDataType != TelemetryDataType::BitField)
                    definition.engineeringType = inputJsonDataType;
                definition.dataType = rawType;
            }
        }
        const QString endianness = item.value(QStringLiteral("endianness")).toString();
        definition.endianness = endianness.compare(QStringLiteral("LittleEndian"), Qt::CaseInsensitive) == 0
            ? Endianness::LittleEndian : Endianness::BigEndian;
        const QString numbering = item.value(QStringLiteral("bitNumbering")).toString();
        definition.bitNumbering = numbering.compare(QStringLiteral("LSB0"), Qt::CaseInsensitive) == 0
            ? BitNumbering::LSB0 : numbering.compare(QStringLiteral("MSB0"), Qt::CaseInsensitive) == 0
                ? BitNumbering::MSB0 : BitNumbering::Unspecified;
        definition.isDerived = item.value(QStringLiteral("isDerived")).toBool(false);
        const QJsonValue formulaValue = conversion.value(QStringLiteral("formula"));
        if (!formulaValue.isUndefined()) {
            FormulaDefinition formula;
            if (!formulaFromJson(formulaValue, &formula, definition.id, error)) return false;
            definition.formula = formula;
        }
        if (!validateLegacyConversionProjection(definition, legacy, error)) return false;
        definition.replayContext = legacy.value(QStringLiteral("ReplayContext")).toBool(false);
        const QJsonValue enabledValue = item.value(QStringLiteral("enabled"));
        if (!enabledValue.isUndefined() && !enabledValue.isBool()) {
            return fail(error, QStringLiteral("第 %1 个遥测定义的 enabled 必须是布尔值。")
                                   .arg(i + 1));
        }
        definition.enabled = enabledValue.toBool(true);
        definition.availability = item.value(QStringLiteral("availability"))
            .toString(QStringLiteral("available"));
        if (definition.availability == QStringLiteral("conversion_unresolved"))
            definition.enabled = false;
        const QJsonValue decodeConditionValue = item.value(QStringLiteral("decodeCondition"));
        if (!decodeConditionValue.isUndefined()) {
            if (!decodeConditionValue.isObject())
                return fail(error, QStringLiteral("第 %1 个遥测定义的 decodeCondition 必须是对象。")
                                      .arg(i + 1));
            QString conditionError;
            if (!ProtocolCondition::normalize(decodeConditionValue.toObject(),
                                              &definition.decodeCondition,
                                              &conditionError))
                return fail(error, QStringLiteral("第 %1 个遥测定义的 decodeCondition 无效：%2")
                                      .arg(i + 1).arg(conditionError));
        }
        if (definition.decodeCondition.isEmpty()) {
            const QString legacyCondition = legacy.value(QStringLiteral("Condition"))
                .toString().trimmed();
            if (!legacyCondition.isEmpty()
                && !parseLegacySingleCondition(legacyCondition, &definition.decodeCondition))
                return fail(error, QStringLiteral(
                    "遥测 %1 的旧 Condition 无法无歧义还原；请从 XML 导入时确认条件后再保存。")
                    .arg(definition.id));
        }
        const QJsonValue payloadOverride = item.value(
            QStringLiteral("payloadByteOrderOverride"));
        if (!payloadOverride.isUndefined()) {
            const QString setting = payloadOverride.toString();
            if (!payloadOverride.isString()
                || (setting != QStringLiteral("big")
                    && setting != QStringLiteral("little"))) {
                return fail(error, QStringLiteral(
                    "第 %1 个遥测定义的 payloadByteOrderOverride 必须为 big 或 little。")
                    .arg(i + 1));
            }
            definition.payloadByteOrderOverride = setting == QStringLiteral("little")
                ? Endianness::LittleEndian : Endianness::BigEndian;
        } else if (!legacy.value(QStringLiteral("BytesOrder")).toString().trimmed().isEmpty()) {
            const bool protocolLittle = root.value(QStringLiteral("defaultEndianness"))
                .toString(QStringLiteral("BigEndian"))
                .compare(QStringLiteral("LittleEndian"), Qt::CaseInsensitive) == 0;
            if ((definition.endianness == Endianness::LittleEndian) != protocolLittle)
                definition.payloadByteOrderOverride = definition.endianness;
        }
        const QString legacyGroupName = legacy.value(QStringLiteral("GroupName")).toString().trimmed();
        if (!legacyGroupName.isEmpty()) {
            if (!originalSubsystem.isEmpty() && originalSubsystem != legacyGroupName)
                legacySubsystemGroups.insert(originalSubsystem, legacyGroupName);
            definition.subsystem = legacyGroupName;
        }
        const QString oldOriginalId = legacy.value(QStringLiteral("ProtocolSetOriginalId"))
            .toString().trimmed();
        if (!oldOriginalId.isEmpty() && oldOriginalId != definition.id) {
            if (!definition.originalId.isEmpty() && definition.originalId != oldOriginalId)
                return fail(error, QStringLiteral("遥测 %1 的 originalId 与旧来源 ID 冲突。")
                                   .arg(definition.id));
            definition.originalId = oldOriginalId;
        }
        normalizeLegacyDefinition(&definition);
        const QString normalizedType = dataTypeToString(definition.dataType);
        const bool paddedFloat32 = normalizedType == QStringLiteral("Float32")
            && definition.elementCount == 1
            && (definition.elementLength <= 0 || definition.elementLength == definition.declaredLength)
            && Float32Padding::matches(definition.rawFloatPaddingMode,
                definition.declaredLength, definition.bitWidth, definition.streamBit);
        if (!definition.rawFloatPaddingMode.isEmpty() && !paddedFloat32)
            return fail(error, QStringLiteral(
                "遥测 %1 的 Float32 零扩展模式与位宽或实际物理覆盖长度不匹配。")
                .arg(definition.id));
        if (!normalizedType.endsWith(QStringLiteral("Array"))
            && (normalizedType == QStringLiteral("Float32")
                || normalizedType == QStringLiteral("Float64"))
            && (definition.bitWidth > 0 || definition.declaredLength > 0)) {
            const int expectedBits = normalizedType == QStringLiteral("Float32") ? 32 : 64;
            const int actualBits = definition.bitWidth > 0
                ? definition.bitWidth : static_cast<int>(definition.declaredLength * 8);
            if ((!paddedFloat32 && actualBits != expectedBits)
                || (!paddedFloat32 && definition.streamBit != 7))
                return fail(error, QStringLiteral(
                    "遥测 %1 的浮点原始位长为 %2 bit，需标准 %3 bit 或有效的 Float32 短位宽零扩展，起始位为 D%4。")
                    .arg(definition.id).arg(actualBits).arg(expectedBits)
                    .arg(definition.streamBit));
        }
        ids.insert(definition.id);
        legacyRows.append(legacy);
        parsed.push_back(std::move(definition));
    }

    QJsonObject model = root.value(QStringLiteral("telemetryModel")).toObject();
    if (!projectLegacyProtocol(&parsed, legacyRows, root, &model, error)) return false;
    model = ProtocolDatagramFraming::normalizedModel(model);
    if (!model.isEmpty()) {
        QJsonObject normalizedRoot = root;
        normalizedRoot.insert(QStringLiteral("telemetryModel"), model);
        if (!TelemetryProtocolModel::validate(normalizedRoot, error)) return false;
        const QJsonArray oldPackets = model.value(QStringLiteral("packets")).toArray();
        QJsonObject stableModel = TelemetryProtocolModel::withStablePacketDefinitionIds(
            model, stableProtocolIdentity(root));
        const QJsonArray stablePackets = stableModel.value(QStringLiteral("packets")).toArray();
        QHash<QString, QString> packetIdRemap;
        const int packetCount = qMin(oldPackets.size(), stablePackets.size());
        for (int packetIndex = 0; packetIndex < packetCount; ++packetIndex) {
            const QString oldId = oldPackets.at(packetIndex).toObject()
                .value(QStringLiteral("id")).toString();
            const QString newId = stablePackets.at(packetIndex).toObject()
                .value(QStringLiteral("id")).toString();
            if (!oldId.isEmpty() && !newId.isEmpty() && oldId != newId)
                packetIdRemap.insert(oldId, newId);
        }
        if (!packetIdRemap.isEmpty()) {
            for (TelemetryDefinition& definition : parsed)
                for (TelemetryPacketBinding& binding : definition.packetBindings)
                    if (packetIdRemap.contains(binding.packetId))
                        binding.packetId = packetIdRemap.value(binding.packetId);
        }
        model = std::move(stableModel);
        if (!TelemetryProtocolModel::resolvePacketBindings(&parsed, model, error)) return false;
    } else if (std::any_of(parsed.cbegin(), parsed.cend(),
                   [](const TelemetryDefinition& definition) {
                       return !definition.packetBindings.isEmpty();
                   })) {
        return fail(error, QStringLiteral("遥测存在 packetBindings，但协议缺少 telemetryModel。"));
    }
    *definitions = std::move(parsed);
    if (metadata) {
        *metadata = root;
        metadata->remove(QStringLiteral("telemetry"));
        metadata->remove(QStringLiteral("legacyDatabase"));
        if (model.isEmpty()) metadata->remove(QStringLiteral("telemetryModel"));
        else metadata->insert(QStringLiteral("telemetryModel"), model);
        QJsonArray normalizedPacketOrder;
        QSet<QString> packetNames;
        const auto appendPacket = [&](const QString& value) {
            const QString packet = value.trimmed();
            if (!packet.isEmpty() && !packetNames.contains(packet)) {
                packetNames.insert(packet);
                normalizedPacketOrder.append(packet);
            }
        };
        for (const QJsonValue& value : root.value(QStringLiteral("packetOrder")).toArray()) {
            const QString original = value.toString().trimmed();
            if (original.isEmpty()) continue;
            appendPacket(legacySubsystemGroups.value(original, original));
        }
        for (const TelemetryDefinition& definition : *definitions) {
            if (!definition.subsystem.isEmpty()
                && definition.subsystem != QStringLiteral("未分类")) {
                appendPacket(definition.subsystem);
            }
        }
        if (root.contains(QStringLiteral("packetOrder")) || !normalizedPacketOrder.isEmpty())
            metadata->insert(QStringLiteral("packetOrder"), normalizedPacketOrder);
    }
    if (error) {
        error->clear();
    }
    return true;
}

QJsonObject ProtocolJsonCodec::toJsonObject(
    const QVector<TelemetryDefinition>& definitions, const QJsonObject& metadata,
    QString* error)
{
    if (error) error->clear();
    const QJsonObject packetModel = metadata.value(QStringLiteral("telemetryModel")).toObject();
    const bool hasPacketBindings = std::any_of(definitions.cbegin(), definitions.cend(),
        [](const TelemetryDefinition& definition) {
            return !definition.packetBindings.isEmpty();
        });
    if (hasPacketBindings && packetModel.isEmpty()) {
        if (error) *error = QStringLiteral(
            "正式协议保存失败：遥测存在 packetBindings，但缺少 telemetryModel PacketDefinition。");
        return {};
    }
    if (!packetModel.isEmpty()) {
        const QJsonObject probe{{QStringLiteral("telemetryModel"), packetModel}};
        if (!TelemetryProtocolModel::validate(probe, error)) return {};
        if (!TelemetryProtocolModel::validatePacketBindings(definitions, packetModel, error))
            return {};
    }
    QHash<QString, QString> conditionIds;
    QJsonObject conditionDefinitions;
    QJsonArray array;
    for (const TelemetryDefinition& definition : definitions) {
        if (!validateTypedFormula(definition, error)) return {};
            array.append(formalTelemetryObject(telemetryDefinitionToJson(
                definition, &conditionIds, &conditionDefinitions)));
    }
    QJsonObject serializedMetadata = metadata;
    serializedMetadata.remove(QStringLiteral("conditionDefinitions"));
    QJsonObject model = ProtocolDatagramFraming::normalizedModel(metadata.value(QStringLiteral("telemetryModel")).toObject());
    if (!model.isEmpty()) {
        const QJsonObject sourceDefinitions = metadata.value(
            QStringLiteral("conditionDefinitions")).toObject();
        QJsonArray packets;
        for (const QJsonValue& packetValue : model.value(QStringLiteral("packets")).toArray()) {
            QJsonObject packet = packetValue.toObject();
            QJsonObject condition;
            if (packet.contains(QStringLiteral("conditionRef"))
                && !packet.contains(QStringLiteral("condition"))) {
                QJsonObject resolved;
                if (referencedCondition(packet.value(QStringLiteral("conditionRef")),
                                        sourceDefinitions, QStringLiteral("packet"),
                                        &resolved, nullptr)) {
                    condition = resolved;
                    packet.remove(QStringLiteral("conditionRef"));
                    packet.insert(QStringLiteral("condition"), condition);
                }
            }
            if (packet.value(QStringLiteral("condition")).isObject()) {
                QJsonObject normalized;
                if (ProtocolCondition::normalize(packet.value(QStringLiteral("condition")).toObject(),
                                                 &normalized)
                    && !normalized.isEmpty()) {
                    const QString conditionRef = registerCondition(
                        normalized, &conditionIds, &conditionDefinitions);
                    if (!conditionRef.isEmpty()) {
                        packet.remove(QStringLiteral("condition"));
                        packet.insert(QStringLiteral("conditionRef"), conditionRef);
                    }
                } else {
                    packet.remove(QStringLiteral("condition"));
                }
            }
            packets.append(packet);
        }
        if (model.contains(QStringLiteral("packets")))
            model.insert(QStringLiteral("packets"), packets);
        serializedMetadata.insert(QStringLiteral("telemetryModel"), model);
    }

    QJsonObject root;
    root.insert(QStringLiteral("documentType"),
                QStringLiteral("vtm.telemetry-protocol"));
    root.insert(QStringLiteral("schemaVersion"), serializedMetadata.value(QStringLiteral("schemaVersion"))
        .toString(QStringLiteral("2.0")));
    root.insert(QStringLiteral("protocolName"), serializedMetadata.value(QStringLiteral("protocolName"))
        .toString(QStringLiteral("Telemetry Protocol")));
    for (const QString& key : {QStringLiteral("protocolId"), QStringLiteral("protocolVersion"),
             QStringLiteral("createdAt"), QStringLiteral("description"),
             QStringLiteral("sourceFormat"),
             QStringLiteral("defaultEndianness"), QStringLiteral("defaultBitNumbering"),
             QStringLiteral("edsByteOffset"), QStringLiteral("defaultNewTelemetryStart"),
              QStringLiteral("telemetryIdFixedPrefix"), QStringLiteral("telemetryIdFixedSuffix"),
             QStringLiteral("telemetryIdDefaultPacket"),
             QStringLiteral("telemetryIdIncludesPacketNumber"),
             QStringLiteral("packetOrder"),
             QStringLiteral("protocolSources"),
             QStringLiteral("telemetryIdPacketSequences"),
             QStringLiteral("telemetryIdPacketSuffixes"),
             QStringLiteral("displayViews"),
              QStringLiteral("telemetryIdNumberStart"), QStringLiteral("telemetryIdNumberEnd"),
              QStringLiteral("telemetryIdNumberWidth"), QStringLiteral("telemetryModel")}) {
        if (serializedMetadata.contains(key)
            && (!serializedMetadata.value(key).isString() || !serializedMetadata.value(key).toString().isEmpty()
                || key == QStringLiteral("telemetryIdFixedPrefix")
                || key == QStringLiteral("telemetryIdFixedSuffix"))) {
            root.insert(key, serializedMetadata.value(key));
        }
    }
    if (!conditionDefinitions.isEmpty())
        root.insert(QStringLiteral("conditionDefinitions"), conditionDefinitions);
    root.insert(QStringLiteral("telemetry"), array);
    return storageObject(root);
}

QJsonObject ProtocolJsonCodec::definitionToJsonObject(
    const TelemetryDefinition& definition)
{
    if (!validateTypedFormula(definition, nullptr)) return {};
    return formalTelemetryObject(telemetryDefinitionToJson(definition));
}

QJsonObject ProtocolJsonCodec::storageObject(const QJsonObject& protocol)
{
    QJsonObject root = protocol;
    if (root.value(QStringLiteral("telemetryModel")).isObject())
        root.insert(QStringLiteral("telemetryModel"), ProtocolDatagramFraming::normalizedModel(
            root.value(QStringLiteral("telemetryModel")).toObject()));
    if (root.value(QStringLiteral("documentType")).toString()
        == QStringLiteral("vtm.protocol-set")) {
        QJsonArray sources;
        for (const QJsonValue& value : root.value(QStringLiteral("sources")).toArray()) {
            QJsonObject source = value.toObject();
            source.insert(QStringLiteral("protocol"), storageObject(
                source.value(QStringLiteral("protocol")).toObject()));
            sources.append(source);
        }
        root.insert(QStringLiteral("sources"), sources);
        root.remove(QStringLiteral("sourceDocument"));
        root.remove(QStringLiteral("legacyDatabase"));
        return root;
    }
    root.remove(QStringLiteral("sourceDocument"));
    root.remove(QStringLiteral("legacyDatabase"));
    if (root.value(QStringLiteral("telemetry")).isArray()) {
        QJsonArray telemetry;
        for (const QJsonValue& value : root.value(QStringLiteral("telemetry")).toArray()) {
            QJsonObject item = value.toObject();
            item.remove(QStringLiteral("legacy"));
            telemetry.append(formalTelemetryObject(item));
        }
        root.insert(QStringLiteral("telemetry"), telemetry);
    }
    return root;
}

QByteArray ProtocolJsonCodec::toReadableJson(const QJsonObject& object)
{
    const QByteArray indented = QJsonDocument(object).toJson(QJsonDocument::Indented);
    QByteArray readable;
    readable.reserve(indented.size());

    qsizetype lineStart = 0;
    while (lineStart < indented.size()) {
        qsizetype lineEnd = indented.indexOf('\n', lineStart);
        if (lineEnd < 0)
            lineEnd = indented.size();

        qsizetype indentation = 0;
        while (lineStart + indentation < lineEnd
               && indented.at(lineStart + indentation) == ' ') {
            ++indentation;
        }
        for (qsizetype index = 0; index < indentation / 2; ++index)
            readable.append(' ');
        readable.append(indented.constData() + lineStart + indentation,
                        lineEnd - lineStart - indentation);
        if (lineEnd < indented.size())
            readable.append('\n');
        lineStart = lineEnd + 1;
    }
    return readable;
}

bool ProtocolJsonCodec::saveToFile(const QString& filePath,
                                   const QVector<TelemetryDefinition>& definitions,
                                   QString* error, const QJsonObject& metadata)
{
    const QJsonObject root = toJsonObject(definitions, metadata, error);
    if (root.isEmpty()) {
        if (error && error->isEmpty())
            *error = QStringLiteral("协议保存失败：规范化协议对象为空。");
        return false;
    }

    QSaveFile file(filePath);
    if (!file.open(QIODevice::WriteOnly)) {
        if (error) {
            *error = QStringLiteral("协议保存失败：%1").arg(file.errorString());
        }
        return false;
    }
    const QByteArray bytes = toReadableJson(root);
    if (file.write(bytes) != bytes.size() || !file.commit()) {
        if (error) {
            *error = QStringLiteral("协议保存失败：%1").arg(file.errorString());
        }
        return false;
    }
    if (error) {
        error->clear();
    }
    return true;
}

QString ProtocolJsonCodec::dataTypeToString(TelemetryDataType type)
{
    switch (type) {
    case TelemetryDataType::UInt8: return QStringLiteral("UInt8");
    case TelemetryDataType::Int8: return QStringLiteral("Int8");
    case TelemetryDataType::UInt16: return QStringLiteral("UInt16");
    case TelemetryDataType::Int16: return QStringLiteral("Int16");
    case TelemetryDataType::UInt32: return QStringLiteral("UInt32");
    case TelemetryDataType::Int32: return QStringLiteral("Int32");
    case TelemetryDataType::UInt64: return QStringLiteral("UInt64");
    case TelemetryDataType::Int64: return QStringLiteral("Int64");
    case TelemetryDataType::Float32: return QStringLiteral("Float32");
    case TelemetryDataType::Float64: return QStringLiteral("Float64");
    case TelemetryDataType::Boolean: return QStringLiteral("Boolean");
    case TelemetryDataType::Enum: return QStringLiteral("Enum");
    case TelemetryDataType::Float32Array: return QStringLiteral("Float32Array");
    case TelemetryDataType::Float64Array: return QStringLiteral("Float64Array");
    case TelemetryDataType::UInt8Array: return QStringLiteral("UInt8Array");
    case TelemetryDataType::Int8Array: return QStringLiteral("Int8Array");
    case TelemetryDataType::UInt16Array: return QStringLiteral("UInt16Array");
    case TelemetryDataType::Int16Array: return QStringLiteral("Int16Array");
    case TelemetryDataType::UInt32Array: return QStringLiteral("UInt32Array");
    case TelemetryDataType::Int32Array: return QStringLiteral("Int32Array");
    case TelemetryDataType::BitField: return QStringLiteral("BitField");
    }
    return QStringLiteral("Float64");
}

void ProtocolJsonCodec::normalizeLegacyDefinition(TelemetryDefinition* definition)
{
    if (!definition) return;
    const TelemetryDataType originalType = definition->dataType;
    if (originalType != TelemetryDataType::Enum
        && originalType != TelemetryDataType::BitField)
        return;
    bool signedValue = definition->bitFieldSigned;
    if (originalType == TelemetryDataType::Enum)
        definition->semanticType = TelemetrySemanticType::Enum;
    else
        definition->semanticType = TelemetrySemanticType::BitField;
    definition->dataType = integerTypeForWidth(
        originalType == TelemetryDataType::BitField && signedValue,
        definitionIntegerWidth(*definition), false);
    if (originalType == TelemetryDataType::BitField) {
        if (definition->bitWidth <= 0 && definition->declaredLength > 0) {
            definition->bitWidth = static_cast<int>(qMin<qint64>(
                64, definition->declaredLength * 8));
            if (definition->streamBit == 7) definition->bitLsb = 0;
        }
        if (signedValue) definition->bitFieldSigned = true;
    }
}

QString ProtocolJsonCodec::rawDataTypeDisplayName(TelemetryDataType type)
{
    const QString name = dataTypeToString(type);
    const bool array = name.endsWith(QStringLiteral("Array"));
    QString scalar = array ? name.left(name.size() - 5) : name;
    QString display;
    if (scalar.startsWith(QStringLiteral("UInt"))
        || scalar == QStringLiteral("Boolean")
        || scalar == QStringLiteral("Enum")
        || scalar == QStringLiteral("BitField")) {
        display = QStringLiteral("无符号整数");
    } else if (scalar.startsWith(QStringLiteral("Int"))) {
        display = QStringLiteral("补码整数");
    } else if (scalar == QStringLiteral("Float32")) {
        display = QStringLiteral("单精度浮点数");
    } else if (scalar == QStringLiteral("Float64")) {
        display = QStringLiteral("双精度浮点数");
    } else {
        display = QStringLiteral("未知类型");
    }
    return array ? display + QStringLiteral("（数组）") : display;
}

bool ProtocolJsonCodec::rawDataTypeFromDisplayName(const QString& text,
                                                   TelemetryDataType currentType,
                                                   int bitWidth,
                                                   qint64 declaredLength,
                                                   TelemetryDataType* type)
{
    if (!type) return false;
    const QString normalized = normalizedSemanticName(text);
    const bool array = isArrayType(currentType);
    const int currentWidth = typeWidthBits(currentType);
    const int width = bitWidth > 0 ? normalizedIntegerWidth(bitWidth)
        : declaredLength > 0 ? normalizedIntegerWidth(static_cast<int>(qMin<qint64>(64,
                                                                                     declaredLength * 8)))
                             : currentWidth;
    if (normalized == QStringLiteral("无符号整数")) {
        *type = integerTypeForWidth(false, width, array);
        return true;
    }
    if (normalized == QStringLiteral("补码整数")) {
        *type = integerTypeForWidth(true, width, array);
        return true;
    }
    if (normalized == QStringLiteral("单精度浮点数")) {
        *type = array ? TelemetryDataType::Float32Array : TelemetryDataType::Float32;
        return true;
    }
    if (normalized == QStringLiteral("双精度浮点数")) {
        *type = array ? TelemetryDataType::Float64Array : TelemetryDataType::Float64;
        return true;
    }
    return dataTypeFromString(text, type);
}

bool ProtocolJsonCodec::dataTypeFromString(const QString& text, TelemetryDataType* type)
{
    for (int i = 0; i <= static_cast<int>(TelemetryDataType::BitField); ++i) {
        const auto candidate = static_cast<TelemetryDataType>(i);
        if (text.compare(dataTypeToString(candidate), Qt::CaseInsensitive) == 0) {
            if (type) {
                *type = candidate;
            }
            return true;
        }
    }
    return false;
}

QString ProtocolJsonCodec::formulaTypeToString(FormulaType type)
{
    return formulaTypeName(type);
}

bool ProtocolJsonCodec::formulaTypeFromString(const QString& text, FormulaType* type)
{
    return formulaTypeFromName(text, type);
}
