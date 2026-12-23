#include "LegacyXmlProtocolImporter.h"
#include "LegacyConversion.h"
#include "ProtocolCondition.h"
#include "TelemetryProtocolModel.h"
#include "PacketIdentifierValue.h"
#include "Float32Padding.h"
#include "formula/FormulaEngine.h"

#include <QCryptographicHash>
#include <QDateTime>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QSet>
#include <QXmlStreamReader>
#include <QVariant>

#include <algorithm>
#include <cmath>
#include <limits>
#include <optional>

namespace {

const QStringList kLegacyColumns{
    QStringLiteral("ParaCode"), QStringLiteral("ParaName"),
    QStringLiteral("ParaPos"), QStringLiteral("BytesOrder"),
    QStringLiteral("PhysicMean"), QStringLiteral("InputType"),
    QStringLiteral("DataType"), QStringLiteral("FuncStr"),
    QStringLiteral("Coeff")};

QString localName(const QString& name)
{
    const int separator = name.lastIndexOf(QLatin1Char(':'));
    return separator >= 0 ? name.mid(separator + 1) : name;
}

QString localName(const QXmlStreamReader& xml)
{
    return localName(xml.name().toString());
}

QJsonObject issue(const QString& severity, const QString& code, int tableIndex,
                  int rowIndex, const QString& field, const QString& message,
                  const QString& suggestion = {})
{
    QJsonObject result{
        {QStringLiteral("severity"), severity},
        {QStringLiteral("code"), code},
        {QStringLiteral("table_index"), tableIndex},
        {QStringLiteral("row_index"), rowIndex},
        {QStringLiteral("field"), field},
        {QStringLiteral("message"), message},
        {QStringLiteral("suggestion"), suggestion}};
    return result;
}

int skippedConversionCount(const QJsonArray& definitions)
{
    return static_cast<int>(std::count_if(definitions.cbegin(), definitions.cend(),
        [](const QJsonValue& value) {
            return value.toObject().value(QStringLiteral("availability")).toString()
                == QStringLiteral("conversion_unsupported");
        }));
}

bool parsePositions(const QString& text, QVector<QPair<qint64, int>>& positions,
                    bool* hasExplicitBits)
{
    positions.clear();
    if (hasExplicitBits) *hasExplicitBits = true;
    QString normalized = text;
    normalized.replace(QChar(0xFF1B), QLatin1Char(','));
    normalized.replace(QLatin1Char(';'), QLatin1Char(','));
    const QRegularExpression pattern(QStringLiteral(R"(^([0-9]+)(?:\.([0-9]+))?$)"));
    for (const QString& part : normalized.split(QLatin1Char(','))) {
        const QString token = part.trimmed();
        if (token.isEmpty()) continue;
        const QRegularExpressionMatch match = pattern.match(token);
        if (!match.hasMatch()) return false;
        bool byteOk = false;
        const qint64 byte = match.captured(1).toLongLong(&byteOk);
        if (!byteOk) return false;
        int bit = -1;
        if (!match.captured(2).isEmpty()) {
            bool bitOk = false;
            bit = match.captured(2).toInt(&bitOk);
            if (!bitOk || bit < 0 || bit > 7) return false;
        } else if (hasExplicitBits) {
            *hasExplicitBits = false;
        }
        positions.append({byte, bit});
    }
    return !positions.isEmpty();
}

bool hasAnyExplicitBits(const QVector<QPair<qint64, int>>& positions)
{
    return std::any_of(positions.cbegin(), positions.cend(), [](const auto& position) {
        return position.second >= 0;
    });
}

int logicalBitCount(const QVector<QPair<qint64, int>>& positions)
{
    int count = 0;
    for (const auto& position : positions) count += position.second >= 0 ? 1 : 8;
    return count;
}

bool hasPhysicalBitLayout(const QJsonObject& definition)
{
    if (Float32Padding::isShortMode(definition.value(
            QStringLiteral("rawFloatPaddingMode")).toString())) return false;
    if (definition.value(QStringLiteral("bitWidth")).toInt(0) > 0
        || definition.value(QStringLiteral("isDerivedBitField")).toBool(false)) return true;
    for (const QJsonValue& value : definition.value(QStringLiteral("positions")).toArray()) {
        const QJsonObject position = value.toObject();
        if (position.value(QStringLiteral("bit")).toInt(-1) >= 0) return true;
    }
    return false;
}

void normalizePositionOrder(QVector<QPair<qint64, int>>* positions,
                            bool satelliteOrder, bool hasExplicitBits,
                            const QString& byteOrder)
{
    if (!positions || satelliteOrder || hasExplicitBits) return;
    const bool intel = byteOrder == QStringLiteral("Intel");
    std::stable_sort(positions->begin(), positions->end(),
        [intel](const auto& left, const auto& right) {
            return intel ? left.first < right.first : left.first > right.first;
        });
}

bool bytePositionsMatchSpan(const QVector<QPair<qint64, int>>& positions,
                            Endianness endianness)
{
    if (positions.isEmpty()) return false;
    qint64 first = positions.first().first;
    qint64 last = first;
    for (const auto& position : positions) {
        if (position.second >= 0) return false;
        first = qMin(first, position.first);
        last = qMax(last, position.first);
    }
    if (last - first + 1 != positions.size()) return false;
    for (int index = 0; index < positions.size(); ++index) {
        const qint64 expected = endianness == Endianness::LittleEndian
            ? last - index : first + index;
        if (positions.at(index).first != expected) return false;
    }
    return true;
}

bool bitPositionsAreContiguous(const QVector<QPair<qint64, int>>& positions)
{
    if (positions.isEmpty()) return false;
    const qint64 first = positions.first().first * 8 + (7 - positions.first().second);
    for (int index = 0; index < positions.size(); ++index) {
        const auto& position = positions.at(index);
        if (position.second < 0
            || position.first * 8 + (7 - position.second) != first + index)
            return false;
    }
    return true;
}

bool bitPositionsMatchSpan(const QVector<QPair<qint64, int>>& positions,
                           Endianness endianness, BitNumbering numbering)
{
    if (numbering != BitNumbering::LSB0 || !bitPositionsAreContiguous(positions))
        return false;
    qint64 firstByte = positions.first().first;
    qint64 lastByte = firstByte;
    int firstByteHighestBit = -1;
    for (const auto& position : positions) {
        firstByte = qMin(firstByte, position.first);
        lastByte = qMax(lastByte, position.first);
    }
    for (const auto& position : positions)
        if (position.first == firstByte)
            firstByteHighestBit = qMax(firstByteHighestBit, position.second);
    const qint64 spanBytes = lastByte - firstByte + 1;
    const qint64 width = positions.size();
    const int streamBit = firstByteHighestBit >= 0 ? firstByteHighestBit : 7;
    const qint64 bitLsb = spanBytes * 8 - 7 + streamBit - width;
    if (bitLsb < 0) return false;
    for (int index = 0; index < positions.size(); ++index) {
        const qint64 rawBit = bitLsb + width - 1 - index;
        const qint64 expectedByte = endianness == Endianness::LittleEndian
            ? firstByte + rawBit / 8 : lastByte - rawBit / 8;
        const int expectedBit = static_cast<int>(rawBit % 8);
        if (positions.at(index).first != expectedByte
            || positions.at(index).second != expectedBit) return false;
    }
    return true;
}

QJsonArray positionsJson(const QVector<QPair<qint64, int>>& positions)
{
    QJsonArray result;
    for (const auto& position : positions) {
        result.append(QJsonObject{
            {QStringLiteral("byteOffset"), position.first},
            {QStringLiteral("bit"), position.second}});
    }
    return result;
}

QJsonObject diagnosticValues(const QJsonObject& values, const QJsonObject& raw)
{
    QJsonObject result = values;
    for (auto it = raw.constBegin(); it != raw.constEnd(); ++it) {
        if (it.value().isObject())
            result.insert(it.key(), QString::fromUtf8(QJsonDocument(it.value().toObject()).toJson(QJsonDocument::Compact)));
        else if (it.value().isArray())
            result.insert(it.key(), QString::fromUtf8(QJsonDocument(it.value().toArray()).toJson(QJsonDocument::Compact)));
        else result.insert(it.key(), it.value().toVariant().toString());
    }
    for (const QString& node : {QStringLiteral("InputType"), QStringLiteral("TmFunc"), QStringLiteral("Calibration")}) {
        if (raw.contains(node + QStringLiteral("Code")))
            result.insert(node + QStringLiteral("/@code"), raw.value(node + QStringLiteral("Code")));
        const QString nameKey = node == QStringLiteral("InputType") ? node : node + QStringLiteral("Name");
        if (raw.contains(nameKey)) result.insert(node + QStringLiteral("/@name"), raw.value(nameKey));
        const QJsonObject parameters = raw.value(node + QStringLiteral("Parameters")).toObject();
        for (auto it = parameters.constBegin(); it != parameters.constEnd(); ++it)
            result.insert(node + QLatin1Char('/') + it.key(), it.value().toVariant().toString());
    }
    return result;
}

struct BitLayout {
    qint64 firstByte = 0;
    int streamBit = 7;
    int bitWidth = 0;
    qint64 declaredLength = 0;
    bool contiguous = true;
};

BitLayout bitLayout(const QVector<QPair<qint64, int>>& positions,
                    bool hasExplicitBits)
{
    BitLayout result;
    // A valid ParaPos can legitimately start at byte zero, so initialize the
    // range from an actual item instead of using a sentinel byte value.
    result.firstByte = positions.first().first;
    qint64 lastByte = result.firstByte;
    for (const auto& position : positions) {
        result.firstByte = std::min(result.firstByte, position.first);
        lastByte = std::max(lastByte, position.first);
    }
    result.declaredLength = lastByte - result.firstByte + 1;
    if (!hasExplicitBits) {
        result.streamBit = 7;
        result.bitWidth = static_cast<int>(result.declaredLength * 8);
        result.contiguous = true;
        return result;
    }

    QVector<QPair<qint64, int>> explicitPositions;
    explicitPositions.reserve(positions.size());
    for (const auto& position : positions) explicitPositions.append(position);
    int firstByteBit = -1;
    for (const auto& position : explicitPositions) {
        if (position.first == result.firstByte)
            firstByteBit = std::max(firstByteBit, position.second);
    }
    result.streamBit = firstByteBit >= 0 ? firstByteBit : 7;
    result.bitWidth = explicitPositions.size();

    QSet<QString> expected;
    qint64 byte = result.firstByte;
    int bit = result.streamBit;
    for (int index = 0; index < result.bitWidth; ++index) {
        expected.insert(QStringLiteral("%1.%2").arg(byte).arg(bit));
        --bit;
        if (bit < 0) {
            ++byte;
            bit = 7;
        }
    }
    QSet<QString> actual;
    for (const auto& position : explicitPositions)
        actual.insert(QStringLiteral("%1.%2").arg(position.first).arg(position.second));
    result.contiguous = actual == expected;
    return result;
}

QString integerType(const QString& inputType, int bitCount)
{
    QString normalized = inputType.trimmed();
    if (normalized == QStringLiteral("无符号整型")) normalized = QStringLiteral("无符号整数");
    if (normalized == QStringLiteral("双精度浮点")) normalized = QStringLiteral("双精度浮点数");
    if (normalized == QStringLiteral("单精度浮点")) normalized = QStringLiteral("单精度浮点数");
    if (normalized == QStringLiteral("单精度浮点数")) return QStringLiteral("Float32");
    if (normalized == QStringLiteral("双精度浮点数")) return QStringLiteral("Float64");
    if (normalized.compare(QStringLiteral("UInt8"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("UInt16"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("UInt32"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("UInt64"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("Int8"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("Int16"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("Int32"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("Int64"), Qt::CaseInsensitive) == 0)
        return normalized;
    if (normalized.compare(QStringLiteral("Enum"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("BitField"), Qt::CaseInsensitive) == 0
        || normalized.compare(QStringLiteral("Boolean"), Qt::CaseInsensitive) == 0)
        normalized = QStringLiteral("无符号整数");
    const bool signedValue = normalized == QStringLiteral("补码整数")
        || normalized.compare(QStringLiteral("Int"), Qt::CaseInsensitive) == 0;
    if (normalized != QStringLiteral("无符号整数") && !signedValue) return {};
    const int width = bitCount <= 8 ? 8 : bitCount <= 16 ? 16 : bitCount <= 32 ? 32 : 64;
    return QStringLiteral("%1%2").arg(signedValue ? QStringLiteral("Int")
                                                   : QStringLiteral("UInt"))
        .arg(width);
}

int integerTypeWidth(const QString& dataType)
{
    if (dataType.endsWith(QLatin1Char('8'))) return 8;
    if (dataType.endsWith(QStringLiteral("16"))) return 16;
    if (dataType.endsWith(QStringLiteral("32"))) return 32;
    if (dataType.endsWith(QStringLiteral("64"))) return 64;
    return 0;
}

QString engineeringType(const QString& outputType, const QString& rawType)
{
    const int width = integerTypeWidth(rawType);
    if (outputType == QStringLiteral("无符号整型"))
        return width > 0 ? QStringLiteral("UInt%1").arg(width) : QString{};
    if (outputType == QStringLiteral("补码整型"))
        return width > 0 ? QStringLiteral("Int%1").arg(width) : QString{};
    if (outputType == QStringLiteral("单精度浮点型")) return QStringLiteral("Float32");
    if (outputType == QStringLiteral("双精度浮点型")) return QStringLiteral("Float64");
    return {};
}

QJsonObject enumMapping(const QString& text, QStringList* invalidItems)
{
    if (text.trimmed().isEmpty() || text.trimmed() == QStringLiteral("十进制")) return {};
    QJsonObject result;
    for (const QString& item : text.split(QRegularExpression(QStringLiteral("[;；]")))) {
        const QStringList parts = item.split(QRegularExpression(QStringLiteral("[:：]")),
                                             Qt::KeepEmptyParts);
        if (parts.size() != 2) {
            if (invalidItems) invalidItems->append(item.trimmed());
            continue;
        }
        const QString keyText = parts.at(0).trimmed();
        const QString label = parts.at(1).trimmed();
        bool ok = false;
        qint64 key = 0;
        if (keyText.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive))
            key = keyText.mid(2).toLongLong(&ok, 16);
        else if (keyText.endsWith(QLatin1Char('H'), Qt::CaseInsensitive))
            key = keyText.left(keyText.size() - 1).toLongLong(&ok, 16);
        else
            key = keyText.toLongLong(&ok, 10);
        if (!ok || label.isEmpty()) {
            if (invalidItems) invalidItems->append(item.trimmed());
            continue;
        }
        const QString mappingKey = QString::number(key);
        if (result.contains(mappingKey)) {
            if (invalidItems) invalidItems->append(item.trimmed());
            continue;
        }
        result.insert(mappingKey, label);
    }
    return result;
}

struct Conversion {
    std::optional<double> scale;
    double bias = 0.0;
    QString warning;
    QString expression;
};

std::optional<double> constantCoefficient(const QString& source, QString* error)
{
    const QString expression=source.trimmed();
    bool literal=false;double value=expression.toDouble(&literal);
    if(!literal) {
        FormulaEngine engine;
        // Coefficients may contain arithmetic, but no raw/telemetry dependency.
        // Use the product's existing grammar instead of a second evaluator.
        if(!engine.validateExpression(expression,{},error)
            ||!engine.evaluatePreview(expression,{},&value,error))return {};
    }
    if(!std::isfinite(value)) {
        if(error)*error=QStringLiteral("计算结果不是有限数值");
        return {};
    }
    return value;
}

using LegacyConversion::coefficientArguments;

QString canonicalFunction(const QString& function)
{
    const QString text = function.trimmed();
    static const QRegularExpression numbered(QStringLiteral("^Func([0-9]{1,4})$"),
                                               QRegularExpression::CaseInsensitiveOption);
    const auto match = numbered.match(text);
    if (!match.hasMatch()) return text;
    const int number = match.captured(1).toInt();
    return number >= 1 && number <= 17
        ? QStringLiteral("Func%1").arg(number, 4, 10, QLatin1Char('0')) : text;
}

bool isImplementedLegacyFunction(const QString& function)
{
    static const QSet<QString> implemented{
        QStringLiteral("Func0001"), QStringLiteral("Func0002"),
        QStringLiteral("Func0003"), QStringLiteral("Func0004"),
        QStringLiteral("Func0005"), QStringLiteral("Func0006"),
        QStringLiteral("Func0007"), QStringLiteral("Func0008"),
        QStringLiteral("Func0010"), QStringLiteral("Func0017"),
        QStringLiteral("FuncExpr"), QStringLiteral("FuncIfelse")};
    return implemented.contains(function.trimmed());
}

QString satelliteLinearCoefficient(const QJsonObject& parameters, QString* error)
{
    const QString key = parameters.value(QStringLiteral("比例系数k")).toString().trimmed();
    const QString key1 = parameters.value(QStringLiteral("比例系数k1")).toString().trimmed();
    if (!key.isEmpty() && !key1.isEmpty()) {
        QString keyError;
        QString key1Error;
        const auto value = constantCoefficient(key, &keyError);
        const auto value1 = constantCoefficient(key1, &key1Error);
        if (!value || !value1) {
            if (error) *error = QStringLiteral("比例系数k/k1表达式无效：%1%2")
                .arg(keyError, key1Error.isEmpty() ? QString{} : QStringLiteral("；%1").arg(key1Error));
            return {};
        }
        if (*value != *value1) {
            if (error) *error = QStringLiteral("比例系数k 与 比例系数k1 数值冲突。 ");
            return key;
        }
    }
    if (!key.isEmpty()) return key;
    return key1;
}

Conversion linearConversion(const QString& function, const QString& coefficient)
{
    if (function == QStringLiteral("Func0001") || function == QStringLiteral("Func0002")
        || function == QStringLiteral("Func0003") || function == QStringLiteral("Func0004"))
        return {1.0, 0.0, {}};
    if (function == QStringLiteral("Func0005") || function == QStringLiteral("Func0006")
        || function == QStringLiteral("Func0007") || function == QStringLiteral("Func0008")) {
        QString error;const auto evaluated=constantCoefficient(coefficient,&error);
        if(!evaluated)return {std::nullopt,0.0,QStringLiteral("换算系数表达式“%1”无效：%2").arg(coefficient,error)};
        const double number=*evaluated;
        if (function == QStringLiteral("Func0005")) return {1.0, number, {}};
        if (function == QStringLiteral("Func0006")) return {1.0, -number, {}};
        if (function == QStringLiteral("Func0007")) return {number, 0.0, {}};
        if (number == 0.0) return {std::nullopt, 0.0, QStringLiteral("除数不能为零")};
        if(!std::isfinite(1.0/number))return {std::nullopt,0.0,QStringLiteral("除数倒数超出有限数值范围")};
        return {1.0 / number, 0.0, {}};
    }
    if (function == QStringLiteral("Func0017")) {
        const QStringList parts = coefficientArguments(coefficient);
        if (parts.size() == 2) {
            QString error;const auto number=constantCoefficient(parts.at(1),&error);
            if(number)return {*number,0.0,{}};
            return {std::nullopt,0.0,QStringLiteral("Func0017 系数表达式无效：%1").arg(error)};
        }
        return {std::nullopt, 0.0, QStringLiteral("Func0017 系数应为“遥测代号,数值系数”")};
    }
    if (function == QStringLiteral("Func0010")) {
        const QStringList parts = coefficientArguments(coefficient);
        if (parts.size() == 2) {
            QString error;const auto scale=constantCoefficient(parts.at(0),&error);
            if(!scale)return {std::nullopt,0.0,QStringLiteral("Func0010 比例系数表达式无效：%1").arg(error)};
            const auto bias=constantCoefficient(parts.at(1),&error);
            if(bias)return {*scale,*bias,{}};
            return {std::nullopt,0.0,QStringLiteral("Func0010 偏移量表达式无效：%1").arg(error)};
        }
        return {std::nullopt, 0.0, QStringLiteral("Func0010 系数应为“k,b”")};
    }
    if (function == QStringLiteral("FuncExpr"))
        return {1.0, 0.0, {}, coefficient.trimmed()};
    if (function == QStringLiteral("FuncIfelse"))
        return {1.0, 0.0, {}};
    return {std::nullopt, 0.0, QStringLiteral("未识别旧版换算函数 %1").arg(function)};
}

QString normalizedLegacyExpression(QString expression, const QString& telemetryId)
{
    expression = expression.trimmed();
    // Satellite XML stores FuncExpr as an assignment, for example
    // "TMK3074_1=-44.3*TMK3074+99.1".  The internal formula language stores
    // only the right-hand expression and uses raw for the current telemetry.
    // Strip only an assignment whose left side is this telemetry ID so a
    // malformed expression or a comparison is not silently rewritten.
    static const QRegularExpression assignment(
        QStringLiteral(R"(^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?![=])(.+)$)"));
    const QRegularExpressionMatch assignmentMatch = assignment.match(expression);
    if (assignmentMatch.hasMatch()
        && assignmentMatch.captured(1).compare(telemetryId, Qt::CaseInsensitive) == 0)
        expression = assignmentMatch.captured(2).trimmed();
    expression.replace(QRegularExpression(QStringLiteral(R"(\bMath\.)"),
                                           QRegularExpression::CaseInsensitiveOption),
                       QString{});
    expression.replace(QRegularExpression(QStringLiteral(R"(\bln\b)"),
                                           QRegularExpression::CaseInsensitiveOption),
                       QStringLiteral("log"));
    if (!telemetryId.isEmpty()) {
        const QRegularExpression self(
            QStringLiteral("(?<![A-Za-z0-9_])%1(?![A-Za-z0-9_])")
                .arg(QRegularExpression::escape(telemetryId)),
            QRegularExpression::CaseInsensitiveOption);
        expression.replace(self, QStringLiteral("raw"));
    }
    return expression.trimmed();
}

QJsonArray legacyExpressionDependencies(const QString& expression)
{
    static const QSet<QString> functions{
        QStringLiteral("abs"), QStringLiteral("sqrt"), QStringLiteral("pow"),
        QStringLiteral("min"), QStringLiteral("max"), QStringLiteral("round"),
        QStringLiteral("floor"), QStringLiteral("ceil"), QStringLiteral("sin"),
        QStringLiteral("cos"), QStringLiteral("tan"), QStringLiteral("asin"),
        QStringLiteral("acos"), QStringLiteral("atan"), QStringLiteral("atan2"),
        QStringLiteral("exp"), QStringLiteral("log"), QStringLiteral("log10"),
        QStringLiteral("ifelse")};
    QJsonArray dependencies{QStringLiteral("raw")};
    QSet<QString> seen{QStringLiteral("raw")};
    const QRegularExpression identifier(QStringLiteral(R"([A-Za-z_][A-Za-z0-9_]*)"));
    auto matches = identifier.globalMatch(expression);
    while (matches.hasNext()) {
        const QString name = matches.next().captured(0);
        if (name.compare(QStringLiteral("raw"), Qt::CaseInsensitive) == 0
            || name.compare(QStringLiteral("k"), Qt::CaseInsensitive) == 0
            || name.compare(QStringLiteral("b"), Qt::CaseInsensitive) == 0
            || functions.contains(name.toLower()) || seen.contains(name)) continue;
        seen.insert(name);
        dependencies.append(name);
    }
    return dependencies;
}

QJsonObject legacyFormula(const QString& function, const Conversion& conversion,
                          const QString& telemetryId)
{
    if ((function == QStringLiteral("FuncExpr")
         || function == QStringLiteral("FuncIfelse"))
        && !conversion.expression.isEmpty()) {
        const QString expression = normalizedLegacyExpression(conversion.expression, telemetryId);
        if (expression.isEmpty()) return {};
        return QJsonObject{
            {QStringLiteral("formulaId"), telemetryId + QLatin1Char('-') + function},
            {QStringLiteral("type"), QStringLiteral("ArithmeticExpression")},
            {QStringLiteral("expression"), expression},
            {QStringLiteral("dependencies"), legacyExpressionDependencies(expression)},
            {QStringLiteral("parameters"), QJsonObject{}},
            {QStringLiteral("missingPolicy"), QStringLiteral("Invalid")},
            {QStringLiteral("maxAgeMs"), 100}};
    }
    return {};
}

QJsonObject parseRecord(QXmlStreamReader& xml)
{
    QJsonObject raw;
    while (xml.readNextStartElement()) {
        const QString childName = localName(xml);
        raw.insert(childName, xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed());
    }
    return raw;
}

QJsonObject valuesForColumns(const QJsonObject& raw)
{
    QJsonObject values;
    for (const QString& column : kLegacyColumns)
        values.insert(column, raw.value(column).toString());
    return values;
}

struct SatelliteCatalogs;
bool validateSatelliteRecordCatalogs(const QJsonObject& raw,
                                     const SatelliteCatalogs& catalogs,
                                     const QString& telemetryId,
                                     int tableIndex, int rowIndex,
                                     int logicalBits, QJsonArray* issues);

QJsonObject makeDefinition(const QJsonObject& values, const QJsonObject& raw,
                           const QFileInfo& source, const QString& subsystem,
                           int tableIndex, int rowIndex, bool satellitePositionOrder,
                           const SatelliteCatalogs* catalogs, QJsonArray* issues)
{
    const QString telemetryId = values.value(QStringLiteral("ParaCode")).toString().trimmed();
    const QString name = values.value(QStringLiteral("ParaName")).toString().trimmed();
    // Partial definitions exist only in the import draft. Preserve unsupported
    // input as text; the formal codec and import errors still block activation.
    QJsonObject partial{
        {QStringLiteral("id"), telemetryId}, {QStringLiteral("name"), name},
        {QStringLiteral("subsystem"), subsystem},
        {QStringLiteral("sourceTableIndex"), tableIndex},
        {QStringLiteral("sourceRowIndex"), rowIndex},
        {QStringLiteral("sourceOrder"), rowIndex + 1},
        {QStringLiteral("streamPosition"), values.value(QStringLiteral("ParaPos"))},
        {QStringLiteral("declaredLength"), QString{}},
        {QStringLiteral("dataType"), values.value(QStringLiteral("InputType"))},
        {QStringLiteral("endianness"), values.value(QStringLiteral("BytesOrder"))},
        {QStringLiteral("bitNumbering"), QStringLiteral("Unspecified")},
        {QStringLiteral("elementCount"), 1}, {QStringLiteral("elementLength"), -1},
        {QStringLiteral("streamBit"), 7}, {QStringLiteral("bitWidth"), 0},
        {QStringLiteral("semanticType"), QStringLiteral("Numeric")},
        {QStringLiteral("enabled"), true}};
    if (telemetryId.isEmpty())
        issues->append(issue(QStringLiteral("error"), QStringLiteral("TELEMETRY_ID_EMPTY"),
                             tableIndex, rowIndex, QStringLiteral("ParaCode"),
                             QStringLiteral("ParaCode 为空。")));
    if (name.isEmpty())
        issues->append(issue(QStringLiteral("error"), QStringLiteral("TELEMETRY_NAME_EMPTY"),
                             tableIndex, rowIndex, QStringLiteral("ParaName"),
                             QStringLiteral("ParaName 为空。")));

    QVector<QPair<qint64, int>> positions;
    bool allExplicitBits = true;
    if (!parsePositions(values.value(QStringLiteral("ParaPos")).toString(), positions,
                        &allExplicitBits)) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("LEGACY_POSITION_INVALID"),
                             tableIndex, rowIndex, QStringLiteral("ParaPos"),
                             QStringLiteral("无法解析 ParaPos“%1”。")
                                 .arg(values.value(QStringLiteral("ParaPos")).toString())));
        return partial;
    }
    const bool hasExplicitBits = hasAnyExplicitBits(positions);
    const QString byteOrder = values.value(QStringLiteral("BytesOrder")).toString().trimmed();
    if (byteOrder != QStringLiteral("Intel")
        && byteOrder != QStringLiteral("Motorola")) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("BYTE_ORDER_UNSUPPORTED"),
                             tableIndex, rowIndex, QStringLiteral("BytesOrder"),
                             QStringLiteral("字节序缺失或无法识别：%1").arg(byteOrder)));
        return partial;
    }
    normalizePositionOrder(&positions, satellitePositionOrder, hasExplicitBits, byteOrder);
    const Endianness endianness = byteOrder == QStringLiteral("Intel")
        ? Endianness::LittleEndian : Endianness::BigEndian;
    const BitLayout layout = bitLayout(positions, allExplicitBits);
    const int bitCount = logicalBitCount(positions);
    partial.insert(QStringLiteral("streamPosition"), layout.firstByte);
    partial.insert(QStringLiteral("declaredLength"), layout.declaredLength);
    partial.insert(QStringLiteral("streamBit"), hasExplicitBits ? layout.streamBit : 7);
    partial.insert(QStringLiteral("endianness"), endianness == Endianness::LittleEndian
        ? QStringLiteral("LittleEndian") : QStringLiteral("BigEndian"));
    if (bitCount <= 0 || bitCount > 64) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("POSITION_WIDTH_INVALID"),
                             tableIndex, rowIndex, QStringLiteral("ParaPos"),
                             QStringLiteral("物理取位宽度必须在 1 到 64 bit 之间，当前为 %1 bit。")
                                 .arg(bitCount)));
        return partial;
    }
    if (satellitePositionOrder && catalogs
        && !validateSatelliteRecordCatalogs(raw, *catalogs, telemetryId,
                                            tableIndex, rowIndex, bitCount, issues))
        return partial;
    QString dataType = integerType(values.value(QStringLiteral("InputType")).toString().trimmed(),
                                   bitCount);
    if (dataType.isEmpty()) {
        const QString inputType = values.value(QStringLiteral("InputType")).toString();
        issues->append(issue(QStringLiteral("error"), QStringLiteral("UNSUPPORTED_PROTOCOL_TYPE"),
                             tableIndex, rowIndex, QStringLiteral("InputType"),
                             QStringLiteral("不支持的 InputType“%1”。").arg(inputType)));
        return partial;
    }

    partial.insert(QStringLiteral("dataType"), dataType);
    QStringList invalidEnumItems;
    const QJsonObject mapping = enumMapping(values.value(QStringLiteral("PhysicMean")).toString(),
                                            &invalidEnumItems);
    if (!invalidEnumItems.isEmpty()) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("ENUM_MAPPING_ITEM_INVALID"),
                             tableIndex, rowIndex, QStringLiteral("PhysicMean"),
                             QStringLiteral("以下枚举项无法解析：%1")
                                 .arg(invalidEnumItems.join(QStringLiteral("；")))));
        return partial;
    }
    const bool signedValue = dataType.startsWith(QStringLiteral("Int"), Qt::CaseInsensitive)
        || values.value(QStringLiteral("InputType")).toString().trimmed()
            == QStringLiteral("补码整数");
    const QString floatPaddingMode = dataType == QStringLiteral("Float32")
        ? Float32Padding::importModeForLayout(layout.declaredLength, bitCount, layout.streamBit)
        : QString{};
    const bool zeroExtendFloat32 = !floatPaddingMode.isEmpty();
    if (dataType == QStringLiteral("Float32") || dataType == QStringLiteral("Float64")) {
        const int expectedWidth = dataType == QStringLiteral("Float32") ? 32 : 64;
        const bool invalidExplicitFloatLayout = hasExplicitBits && !allExplicitBits;
        const bool invalidStandardFloatLayout = !zeroExtendFloat32 && hasExplicitBits
            && (layout.streamBit != 7 || !bitPositionsAreContiguous(positions));
        if ((bitCount != expectedWidth && !zeroExtendFloat32)
            || invalidExplicitFloatLayout || invalidStandardFloatLayout) {
            issues->append(issue(QStringLiteral("error"),
                                 QStringLiteral("FLOAT_BIT_WIDTH_INVALID"), tableIndex,
                                 rowIndex, QStringLiteral("ParaPos"),
                                 QStringLiteral("%1 必须占用 %2 bit 且从 D7 对齐，实际为 %3 bit、D%4。")
                                     .arg(dataType).arg(expectedWidth).arg(bitCount)
                                     .arg(layout.streamBit)));
            return partial;
        }
    }
    if (mapping.isEmpty()
        && !values.value(QStringLiteral("PhysicMean")).toString().trimmed().isEmpty()
               && values.value(QStringLiteral("PhysicMean")).toString().trimmed()
                      != QStringLiteral("十进制")) {
        issues->append(issue(QStringLiteral("warning"),
                             QStringLiteral("LEGACY_PHYSIC_MEAN_UNPARSED"), tableIndex,
                             rowIndex, QStringLiteral("PhysicMean"),
                             QStringLiteral("PhysicMean 已原样保留，但未能转换为枚举：%1")
                                 .arg(values.value(QStringLiteral("PhysicMean")).toString()),
                             QStringLiteral("该说明不会参与解码；请检查是否应配置枚举映射。")));
    }

    const QString originalFunction = values.value(QStringLiteral("FuncStr")).toString().trimmed();
    const QString function = canonicalFunction(originalFunction);
    const QString coefficient = values.value(QStringLiteral("Coeff")).toString().trimmed();
    // The supported nested TMDisplay CRecordDB envelope omits both legacy
    // conversion cells for a direct field. Absence of both means raw identity;
    // a named but unrecognized function or a coefficient without a function
    // remains an explicit conversion error below.
    const bool unsupportedFunction = !function.isEmpty()
        && !isImplementedLegacyFunction(function);
    const Conversion functionConversion = unsupportedFunction
        ? Conversion{1.0, 0.0, {}}
        : function.isEmpty() && coefficient.isEmpty()
            ? Conversion{1.0, 0.0, {}} : linearConversion(function, coefficient);
    Conversion conversion = functionConversion;
    if (!unsupportedFunction && !conversion.warning.isEmpty()) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("CONVERSION_UNSUPPORTED"),
                             tableIndex, rowIndex, QStringLiteral("FuncStr"),
                             conversion.warning));
        return partial;
    }
    if (function == QStringLiteral("FuncIfelse")) {
        if (!satellitePositionOrder) {
            // The nested CRecordDB variant stores only the literal placeholder
            // "FuncIfelse功能未实现" in Coeff and has no executable operands.
            // Keep the typed row visible in the draft, but block formal save
            // rather than treating it as an identity conversion.
            issues->append(issue(QStringLiteral("error"),
                QStringLiteral("CONVERSION_FUNCTION_UNSUPPORTED"), tableIndex, rowIndex,
                QStringLiteral("FuncStr/Coeff"),
                QStringLiteral("CRecordDB 的 FuncIfelse 只有占位文本“%1”，未提供 Case、Expression、Default；无法生成可执行转换。")
                    .arg(coefficient)));
        } else {
            const QJsonObject parameters = raw.value(QStringLiteral("TmFuncParameters")).toObject();
            const QString condition = parameters.value(QStringLiteral("Case")).toString().trimmed();
            const QString expression = parameters.value(QStringLiteral("Expression")).toString().trimmed();
            const QString defaultExpression = parameters.value(QStringLiteral("Default")).toString().trimmed();
            if (condition.isEmpty() || expression.isEmpty() || defaultExpression.isEmpty()) {
                issues->append(issue(QStringLiteral("error"), QStringLiteral("IFELSE_PARAMETER_MISSING"),
                                     tableIndex, rowIndex, QStringLiteral("TmFunc"),
                                     QStringLiteral("FuncIfelse 必须包含 Case、Expression 和 Default。")));
                return partial;
            }
            conversion.expression = QStringLiteral("ifelse(%1, %2, %3)")
                .arg(normalizedLegacyExpression(condition, telemetryId),
                     normalizedLegacyExpression(expression, telemetryId),
                     normalizedLegacyExpression(defaultExpression, telemetryId));
        }
    } else if (function == QStringLiteral("FuncExpr")
               && (conversion.expression.isEmpty()
                   || conversion.expression.contains(QStringLiteral("功能未实现")))) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("CONVERSION_EXPRESSION_MISSING"),
                             tableIndex, rowIndex, QStringLiteral("TmFunc"),
                             QStringLiteral("FuncExpr 缺少可执行表达式。")));
        return partial;
    }

    QJsonObject decodeCondition;
    const QJsonObject sourceCondition = raw.value(QStringLiteral("decodeCondition")).toObject();
    if (!sourceCondition.isEmpty()) {
        QString conditionError;
        if (!ProtocolCondition::normalize(sourceCondition, &decodeCondition, &conditionError)) {
            issues->append(issue(QStringLiteral("error"), QStringLiteral("PROTOCOL_CONDITION_INVALID"),
                                 tableIndex, rowIndex, QStringLiteral("Condition"),
                                 QStringLiteral("解码条件无效：%1").arg(conditionError)));
            return partial;
        }
    }
    const QString outputText = values.value(QStringLiteral("DataType")).toString().trimmed();
    const QString compatibilitySemantic = !satellitePositionOrder
        && (outputText == QStringLiteral("Enum")
            || outputText == QStringLiteral("BitField")) ? outputText : QString{};
    const QString outputType = compatibilitySemantic.isEmpty()
        ? engineeringType(outputText, dataType) : QString{};
    if (!outputText.isEmpty() && compatibilitySemantic.isEmpty() && outputType.isEmpty()) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("OUTPUT_TYPE_UNSUPPORTED"),
                             tableIndex, rowIndex, QStringLiteral("OutputType"),
                             QStringLiteral("不支持的工程输出类型“%1”。").arg(outputText)));
        return partial;
    }
    if (satellitePositionOrder && outputText.isEmpty()) {
        issues->append(issue(QStringLiteral("error"), QStringLiteral("OUTPUT_TYPE_MISSING"),
                             tableIndex, rowIndex, QStringLiteral("OutputType"),
                             QStringLiteral("Satellite XML 未声明 OutputType。")));
        return partial;
    }
    const bool needsPositions = hasExplicitBits
        ? (!allExplicitBits || !bitPositionsMatchSpan(
               positions, endianness, BitNumbering::LSB0))
        : !bytePositionsMatchSpan(positions, endianness);
    QJsonObject definition{
        {QStringLiteral("id"), telemetryId}, {QStringLiteral("name"), name},
        {QStringLiteral("aliases"), QJsonArray{}}, {QStringLiteral("subsystem"), subsystem},
        {QStringLiteral("unit"), raw.value(QStringLiteral("Unit")).toString()},
        {QStringLiteral("dataType"), dataType},
        {QStringLiteral("semanticType"), compatibilitySemantic == QStringLiteral("BitField")
            ? QStringLiteral("BitField") : !mapping.isEmpty()
                || compatibilitySemantic == QStringLiteral("Enum")
                ? QStringLiteral("Enum") : QStringLiteral("Numeric")},
        {QStringLiteral("writable"), false},
        {QStringLiteral("sourceOrder"), rowIndex + 1},
        {QStringLiteral("sourceDocument"), source.fileName()},
        {QStringLiteral("sourceTableIndex"), tableIndex},
        {QStringLiteral("sourceRowIndex"), rowIndex},
        {QStringLiteral("sourceSymbol"), telemetryId},
        {QStringLiteral("streamPosition"), layout.firstByte},
        {QStringLiteral("streamBit"), hasExplicitBits ? layout.streamBit : 7},
        {QStringLiteral("declaredLength"), layout.declaredLength},
        {QStringLiteral("elementCount"), 1},
        {QStringLiteral("elementLength"), layout.declaredLength},
        {QStringLiteral("enumMapping"), mapping},
        {QStringLiteral("bitLsb"), hasExplicitBits && allExplicitBits
            && bitPositionsAreContiguous(positions)
            ? qMax(0, static_cast<int>(layout.declaredLength * 8 - 7
                + layout.streamBit - bitCount)) : 0},
        {QStringLiteral("bitWidth"), hasExplicitBits ? bitCount
            : floatPaddingMode == QString::fromLatin1(Float32Padding::ModeBits)
                ? bitCount : 0},
        {QStringLiteral("bitFieldSigned"), signedValue},
        {QStringLiteral("endianness"), endianness == Endianness::LittleEndian
            ? QStringLiteral("LittleEndian") : QStringLiteral("BigEndian")},
        {QStringLiteral("bitNumbering"), hasExplicitBits && allExplicitBits
                && bitPositionsAreContiguous(positions) ? QStringLiteral("LSB0")
                                                    : QStringLiteral("Unspecified")},
        {QStringLiteral("enabled"), true}, {QStringLiteral("availability"), QStringLiteral("available")}};
    if (zeroExtendFloat32)
        definition.insert(QStringLiteral("rawFloatPaddingMode"), floatPaddingMode);
    if (!originalFunction.isEmpty()) definition.insert("sourceFunction", originalFunction);
    if (!coefficient.isEmpty()) definition.insert("sourceCoefficient", coefficient);
    if (satellitePositionOrder) {
        for (auto key : {"Range", "Display"}) {
            const auto text = raw.value(key).toString().trimmed();
            if (!text.isEmpty() && text != "/")
                definition.insert(key == QLatin1String("Range") ? "normalRange" : "displayType", text);
        }
        QJsonObject attributes;
        for (const auto key : {"DisplayAttributes", "TmFuncName", "TmFuncParameters",
                              "TmFuncSpecial", "CalibrationName", "CalibrationCode", "CalibrationParameters"}) {
            const auto value = raw.value(key);
            if (!value.toString().isEmpty() || !value.toObject().isEmpty()) attributes.insert(key, value);
        }
        if (raw.contains("TmFuncOrder")) attributes.insert("TmFuncOrder", raw.value("TmFuncOrder"));
        if (!attributes.isEmpty()) definition.insert("satelliteAttributes", attributes);
    }
    if (unsupportedFunction && function.startsWith("Func") && function.size() == 8
        && function.mid(4).toInt() >= 1 && function.mid(4).toInt() <= 15) {
        definition.insert("enabled", false);
        definition.insert("availability", "conversion_unresolved");
        issues->append(issue("warning", "CONVERSION_FUNCTION_UNRESOLVED", tableIndex, rowIndex,
            "TmFunc/@code", QStringLiteral("遥测 %1 的 %2（无法解析），已保留公式及系数并停用该项。")
                .arg(telemetryId, originalFunction)));
    } else if (unsupportedFunction) {
        const bool enabledBeforeUnsupported = definition.value(QStringLiteral("enabled")).toBool(true);
        definition.insert(QStringLiteral("enabled"), false);
        definition.insert(QStringLiteral("availability"), QStringLiteral("conversion_unsupported"));
        definition.insert(QStringLiteral("unsupportedConversion"), QJsonObject{
            {QStringLiteral("code"), function},
            {QStringLiteral("name"), raw.value(QStringLiteral("TmFuncName")).toString()},
            {QStringLiteral("parameters"), raw.value(QStringLiteral("TmFuncParameters")).toObject()},
            {QStringLiteral("rawCoefficient"), coefficient},
            {QStringLiteral("enabledBeforeUnsupported"), enabledBeforeUnsupported}});
        issues->append(issue(QStringLiteral("error"),
            QStringLiteral("CONVERSION_FUNCTION_SKIPPED"), tableIndex, rowIndex,
            QStringLiteral("TmFunc/@code"),
            QStringLiteral("遥测 %1 的换算函数 %2 暂不支持，必须修正后才能保存正式协议。")
                .arg(telemetryId, function),
            QStringLiteral("原换算函数代码和参数已保留。请配置受支持的换算方式或输入等价公式。")));
    }
    if (needsPositions)
        definition.insert(QStringLiteral("positions"), positionsJson(positions));
    const QJsonObject formula = legacyFormula(function, conversion, telemetryId);
    QJsonObject conversionObject;
    if (formula.isEmpty()) {
        if (conversion.scale.has_value() && *conversion.scale != 1.0)
            conversionObject.insert(QStringLiteral("scale"), *conversion.scale);
        if (conversion.bias != 0.0)
            conversionObject.insert(QStringLiteral("bias"), conversion.bias);
    } else {
        conversionObject.insert(QStringLiteral("formula"), formula);
    }
    if (!outputType.isEmpty() && outputType != dataType)
        conversionObject.insert(QStringLiteral("outputType"), outputType);
    if (!conversionObject.isEmpty())
        definition.insert(QStringLiteral("conversion"), conversionObject);
    if (mapping.isEmpty()) {
        const QString description = values.value(QStringLiteral("PhysicMean")).toString().trimmed();
        if (!description.isEmpty() && description != QStringLiteral("十进制"))
            definition.insert(QStringLiteral("description"), description);
    }
    if (!decodeCondition.isEmpty())
        definition.insert(QStringLiteral("decodeCondition"), decodeCondition);
    if (function == QStringLiteral("Func0017")) {
        const QStringList parts = coefficientArguments(coefficient);
        if (parts.size() == 2) {
            const QString signTelemetryId = parts.at(0).trimmed();
            if (!signTelemetryId.isEmpty())
                definition.insert(QStringLiteral("signTelemetryId"), signTelemetryId);
        }
    }
    return definition;
}

struct NestedLegacyFrame
{
    QJsonObject fields;
    QVector<QJsonObject> records;
};

struct NestedLegacyGroup
{
    QJsonObject fields;
    QVector<NestedLegacyFrame> frames;
    QVector<QJsonObject> records;
};

QString nestedField(const QJsonObject& object, const QString& name,
                    const QString& fallback = {})
{
    const QString value = object.value(name).toString().trimmed();
    return value.isEmpty() ? fallback : value;
}

QString firstRecordField(const QVector<QJsonObject>& records, const QString& name,
                         const QString& fallback = {})
{
    for (const QJsonObject& record : records) {
        const QString value = nestedField(record, name);
        if (!value.isEmpty()) return value;
    }
    return fallback;
}

QString resolvedNestedFrameIdentifier(const QString& groupIdentification,
                                      const QJsonObject& frame,
                                      const QVector<QJsonObject>& records)
{
    const QString explicitIdentifier = nestedField(frame, QStringLiteral("FrameIdenti"));
    if (!explicitIdentifier.isEmpty()) return explicitIdentifier;

    const QStringList parts = groupIdentification.split(QRegularExpression(QStringLiteral("\\s+")),
                                                        Qt::SkipEmptyParts);
    if (parts.size() == 3) {
        bool valid = true;
        for (const QString& part : parts) {
            bool ok = false;
            part.toInt(&ok, 16);
            valid = valid && ok && part.size() <= 2;
        }
        if (valid) return parts.at(2).toUpper();
    }

    QString suffix;
    bool allHaveSameSuffix = !records.isEmpty();
    for (const QJsonObject& record : records) {
        const QString id = nestedField(record, QStringLiteral("ParaCode"));
        const QRegularExpressionMatch match = QRegularExpression(
            QStringLiteral("_([0-9A-Fa-f]{2})$")).match(id);
        if (!match.hasMatch()) {
            allHaveSameSuffix = false;
            break;
        }
        const QString current = match.captured(1).toUpper();
        if (suffix.isEmpty()) suffix = current;
        else if (suffix != current) {
            allHaveSameSuffix = false;
            break;
        }
    }
    return allHaveSameSuffix ? suffix : QString{};
}

bool parseNestedGroupFrameRoute(const QString& groupIdentification,
                                const QString& frameIdentifier,
                                const QString& dataLengthText,
                                const QString& payloadStartText,
                                QJsonObject* route, QString* error)
{
    if (!route) return false;
    QByteArray groupBytes;
    int embeddedSelector = -1;
    const QStringList groupParts = groupIdentification.trimmed().split(
        QRegularExpression(QStringLiteral("\\s+")), Qt::SkipEmptyParts);
    for (const QString& part : groupParts) {
        bool ok = false;
        const int value = part.toInt(&ok, 16);
        if (!ok || value < 0 || value > 255) {
            if (error) *error = QStringLiteral("GroupIdentification 含无效十六进制字节：%1")
                .arg(part);
            return false;
        }
        groupBytes.append(static_cast<char>(value));
    }
    if (groupBytes.size() != 2 && groupBytes.size() != 3) {
        if (error) *error = QStringLiteral("GroupIdentification 必须有两个组字节，可附带一个帧选择字节。");
        return false;
    }
    if (groupBytes.size() == 3)
        embeddedSelector = static_cast<quint8>(groupBytes.at(2));

    int selector = embeddedSelector;
    const QString explicitSelector = frameIdentifier.trimmed();
    if (!explicitSelector.isEmpty()) {
        bool ok = false;
        QString hex = explicitSelector;
        if (hex.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) hex.remove(0, 2);
        selector = hex.toInt(&ok, 16);
        if (!ok || selector < 0 || selector > 255) {
            if (error) *error = QStringLiteral("FrameIdenti 不是有效的一字节十六进制选择器：%1")
                .arg(explicitSelector);
            return false;
        }
    }
    if (selector < 0) {
        if (error) *error = QStringLiteral("缺少 FrameIdenti，且 GroupIdentification 未包含帧选择字节。");
        return false;
    }

    bool lengthOk = false;
    bool payloadStartOk = false;
    const int dataLength = dataLengthText.trimmed().toInt(&lengthOk, 10);
    const int payloadStart = payloadStartText.trimmed().toInt(&payloadStartOk, 10);
    if (!lengthOk || dataLength <= 0 || !payloadStartOk || payloadStart < 0
        || payloadStart >= dataLength) {
        if (error) *error = QStringLiteral(
            "DataLength 与 FrameHeaderLen/DecodeByteStarted 必须是有效字节范围，当前为 %1/%2。")
            .arg(dataLengthText, payloadStartText);
        return false;
    }

    *route = QJsonObject{
        {QStringLiteral("kind"), QStringLiteral("group_frame")},
        {QStringLiteral("groupIdHex"), QStringLiteral("%1 %2")
            .arg(static_cast<quint8>(groupBytes.at(0)), 2, 16, QLatin1Char('0'))
            .arg(static_cast<quint8>(groupBytes.at(1)), 2, 16, QLatin1Char('0'))
            .toUpper()},
        {QStringLiteral("selectorKind"), QStringLiteral("frame_id_hex")},
        {QStringLiteral("selectorValue"), selector},
        {QStringLiteral("dataLength"), dataLength},
        {QStringLiteral("payloadStartByte"), payloadStart}};
    if (error) error->clear();
    return true;
}

bool nestedPacketCondition(const QJsonObject& fields, const QVector<QJsonObject>& records,
                            QJsonObject* condition, QString* error)
{
    if (!condition) return false;
    const auto getField = [&](const QString& name) {
        const QString inFields = nestedField(fields, name);
        return inFields.isEmpty() ? firstRecordField(records, name) : inFields;
    };
    const QString telemetryId = getField(QStringLiteral("ConditionTelemetry"));
    const QString operation = getField(QStringLiteral("ConditionOperation"));
    const QString value = getField(QStringLiteral("ConditionValue"));
    if (telemetryId.isEmpty() && operation.isEmpty() && value.isEmpty()) {
        *condition = {};
        if (error) error->clear();
        return true;
    }
    if (telemetryId.isEmpty() || operation.isEmpty() || value.isEmpty()) {
        if (error) *error = QStringLiteral("条件必须同时包含 ConditionTelemetry、ConditionOperation 和 ConditionValue。");
        return false;
    }
    const QJsonObject source{{QStringLiteral("kind"), QStringLiteral("criterion")},
                             {QStringLiteral("telemetryId"), telemetryId},
                             {QStringLiteral("operator"), operation},
                             {QStringLiteral("value"), value}};
    if (!ProtocolCondition::normalize(source, condition, error)) return false;
    return true;
}

bool importNestedLegacyXml(const QByteArray& bytes, const QFileInfo& source,
                           QJsonObject* draft, QString* error, bool* handled)
{
    if (handled) *handled = false;
    QXmlStreamReader xml(bytes);
    if (!xml.readNextStartElement()) return false;
    if (localName(xml) != QStringLiteral("CRecordDB")) return false;

    QVector<NestedLegacyGroup> groups;
    NestedLegacyGroup currentGroup;
    NestedLegacyFrame currentFrame;
    bool inGroup = false;
    bool inFrame = false;
    const auto isContainer = [](const QString& name) {
        return name == QStringLiteral("CRecordDB")
            || name == QStringLiteral("GroupInfoList")
            || name == QStringLiteral("CGroupInfo")
            || name == QStringLiteral("FrameDataList")
            || name == QStringLiteral("CFrameDataInfo")
            || name == QStringLiteral("RecordList");
    };

    while (!xml.atEnd()) {
        const QXmlStreamReader::TokenType token = xml.readNext();
        if (token == QXmlStreamReader::StartElement) {
            const QString name = localName(xml);
            if (name == QStringLiteral("CGroupInfo")) {
                currentGroup = {};
                inGroup = true;
                inFrame = false;
                continue;
            }
            if (name == QStringLiteral("CFrameDataInfo") && inGroup) {
                currentFrame = {};
                inFrame = true;
                continue;
            }
            if (name == QStringLiteral("CRecordInfo")) {
                const QJsonObject record = parseRecord(xml);
                if (inFrame) currentFrame.records.append(record);
                else if (inGroup) currentGroup.records.append(record);
                else {
                    // A flat CRecordDB is handled by the legacy path below;
                    // nested records are the only records consumed here.
                }
                continue;
            }
            if ((inGroup || inFrame) && !isContainer(name)) {
                const QString value = xml.readElementText(
                    QXmlStreamReader::SkipChildElements).trimmed();
                if (inFrame) currentFrame.fields.insert(name, value);
                else currentGroup.fields.insert(name, value);
            }
        } else if (token == QXmlStreamReader::EndElement) {
            const QString name = localName(xml);
            if (name == QStringLiteral("CFrameDataInfo") && inFrame) {
                currentGroup.frames.append(currentFrame);
                currentFrame = {};
                inFrame = false;
            } else if (name == QStringLiteral("CGroupInfo") && inGroup) {
                groups.append(currentGroup);
                currentGroup = {};
                inGroup = false;
            }
        }
    }
    if (xml.hasError()) {
        if (error) *error = QStringLiteral("TMDisplay XML 语法错误（第 %1 行，第 %2 列）：%3")
            .arg(xml.lineNumber()).arg(xml.columnNumber()).arg(xml.errorString());
        return true;
    }
    if (groups.isEmpty()) return true;
    if (handled) *handled = true;

    QJsonArray issues;
    QJsonArray definitions;
    QJsonArray tables;
    QJsonArray routePackets;
    QVector<QString> packetOrder;
    QHash<QString, int> routePacketIndices;
    int tableIndex = 0;
    int rawRecordCount = 0;
    int virtualRecordCount = 0;
    QHash<QString, int> typeCounts;

    const auto appendFrame = [&](const NestedLegacyGroup& group,
                                 const NestedLegacyFrame& frame,
                                 int frameLocalIndex, bool virtualTotal) {
        // Several TMDisplay exports put packet metadata on every CRecordInfo
        // instead of CGroupInfo/CFrameDataInfo.  Promote the first available
        // record value into the frame metadata so XML -> JSON -> Protocol Set
        // does not silently lose route identity or display grouping.
        const QVector<QJsonObject>& records = frame.records.isEmpty()
            ? group.records : frame.records;
        const auto frameField = [&](const QString& name,
                                    const QString& fallback = QString{}) {
            return nestedField(frame.fields, name, firstRecordField(records, name, fallback));
        };
        const auto groupField = [&](const QString& name,
                                    const QString& fallback = QString{}) {
            return nestedField(group.fields, name,
                               frameField(name, firstRecordField(group.records, name, fallback)));
        };
        const QString groupName = groupField(QStringLiteral("GroupName"),
                                             source.completeBaseName());
        const QString frameIndex = frameField(QStringLiteral("FrameIndex"),
                                              QString::number(frameLocalIndex + 1));
        const QString frameName = frameField(QStringLiteral("FrameName"));
        // Each group/frame pair is one runtime route. The name is only the
        // user-facing label; stable identity comes from the typed route too.
        const QString frameDisplayName = frameName.isEmpty()
            ? QStringLiteral("%1 / 第%2帧").arg(groupName, frameIndex)
            : QStringLiteral("%1 / %2").arg(groupName, frameName);
        const QString groupIdentification = groupField(
            QStringLiteral("GroupIdentification"));
        const QString frameIdentifier = frameField(QStringLiteral("FrameIdenti"));
        QJsonObject routeFrame = frame.fields;
        if (!frameIdentifier.isEmpty())
            routeFrame.insert(QStringLiteral("FrameIdenti"), frameIdentifier);
        const QString resolvedFrame = resolvedNestedFrameIdentifier(
            groupIdentification, routeFrame, records);
        const QString dataLength = groupField(
            QStringLiteral("DataLength"), groupField(QStringLiteral("GroupDataLength")));
        const QString explicitDecodeStarted = groupField(
            QStringLiteral("DecodeByteStarted"), groupField(QStringLiteral("FrameHeaderLen")));
        const bool hasRouteEnvelope = !groupIdentification.isEmpty() || !dataLength.isEmpty()
            || !frameIdentifier.isEmpty();
        const QString decodeStarted = explicitDecodeStarted.isEmpty() && hasRouteEnvelope
            ? QStringLiteral("6") : explicitDecodeStarted;
        QString packetId;
        if (!virtualTotal && hasRouteEnvelope) {
            QJsonObject route;
            QString routeError;
            if (!parseNestedGroupFrameRoute(groupIdentification, resolvedFrame, dataLength,
                                            decodeStarted, &route, &routeError)) {
                issues.append(issue(QStringLiteral("error"),
                                    QStringLiteral("LZP_PACKET_ROUTE_INVALID"),
                                    tableIndex, frameLocalIndex, QStringLiteral("telemetryModel.packets.route"),
                                    QStringLiteral("%1 / %2 的路由无法规范化：%3")
                                        .arg(groupName, frameDisplayName, routeError)));
            } else {
                QJsonObject packetCondition;
                QString conditionError;
                if (!nestedPacketCondition(frame.fields.isEmpty() ? group.fields : frame.fields,
                                          records, &packetCondition, &conditionError)) {
                    issues.append(issue(QStringLiteral("error"),
                                        QStringLiteral("LZP_PACKET_CONDITION_INVALID"),
                                        tableIndex, frameLocalIndex,
                                        QStringLiteral("telemetryModel.packets.condition"),
                                        QStringLiteral("%1 / %2 的分包条件无效：%3")
                                            .arg(groupName, frameDisplayName, conditionError)));
                } else {
                    const QString routeKey = route.value(QStringLiteral("groupIdHex")).toString()
                        + QLatin1Char(':')
                        + QString::number(route.value(QStringLiteral("selectorValue")).toInt());
                    const int existingIndex = routePacketIndices.value(routeKey, -1);
                    if (existingIndex >= 0) {
                        const QJsonObject existing = routePackets.at(existingIndex).toObject();
                        if (existing.value(QStringLiteral("route")).toObject() != route
                            || existing.value(QStringLiteral("condition")).toObject()
                                != packetCondition) {
                            issues.append(issue(QStringLiteral("error"),
                                QStringLiteral("LZP_PACKET_ROUTE_CONFLICT"), tableIndex,
                                frameLocalIndex, QStringLiteral("telemetryModel.packets.route"),
                                QStringLiteral("路由 %1 重复出现但包长、payload 起点或条件不同。")
                                    .arg(routeKey)));
                        } else {
                            packetId = existing.value(QStringLiteral("id")).toString();
                        }
                    } else {
                        QJsonObject packet{{QStringLiteral("name"), frameDisplayName},
                                           {QStringLiteral("match"), QJsonArray{}},
                                           {QStringLiteral("route"), route}};
                        if (!packetCondition.isEmpty())
                            packet.insert(QStringLiteral("condition"), packetCondition);
                        packetId = TelemetryProtocolModel::stablePacketDefinitionId(
                            packet, source.completeBaseName());
                        packet.insert(QStringLiteral("id"), packetId);
                        routePacketIndices.insert(routeKey, routePackets.size());
                        routePackets.append(packet);
                    }
                }
            }
        }
        QJsonArray rows;
        int rowIndex = 0;
        for (const QJsonObject& raw : frame.records) {
            ++rawRecordCount;
            if (virtualTotal) ++virtualRecordCount;
            const QJsonObject values = valuesForColumns(raw);
            rows.append(QJsonObject{
                {QStringLiteral("row_index"), rowIndex},
                {QStringLiteral("cells"), QJsonArray{
                    values.value(QStringLiteral("ParaCode")),
                    values.value(QStringLiteral("ParaName")),
                    values.value(QStringLiteral("ParaPos")),
                    values.value(QStringLiteral("BytesOrder")),
                    values.value(QStringLiteral("PhysicMean")),
                    values.value(QStringLiteral("InputType")),
                    values.value(QStringLiteral("DataType")),
                    values.value(QStringLiteral("FuncStr")),
                    values.value(QStringLiteral("Coeff"))}},
                {QStringLiteral("values"), diagnosticValues(values, raw)}});

            if (!virtualTotal) {
                QJsonObject enriched = raw;
                enriched.insert(QStringLiteral("GroupIdentification"), groupIdentification);
                enriched.insert(QStringLiteral("GroupName"), groupName);
                enriched.insert(QStringLiteral("GroupDataLength"), dataLength);
                enriched.insert(QStringLiteral("FrameIndex"), frameIndex);
                enriched.insert(QStringLiteral("FrameName"), frameName);
                enriched.insert(QStringLiteral("FrameIdenti"), frameIdentifier);
                enriched.insert(QStringLiteral("ResolvedFrameIdenti"), resolvedFrame);
                enriched.insert(QStringLiteral("DecodeByteStarted"), decodeStarted);
                enriched.insert(QStringLiteral("FrameHeaderLen"),
                                frameField(QStringLiteral("FrameHeaderLen"),
                                           groupField(QStringLiteral("FrameHeaderLen"))));
                enriched.insert(QStringLiteral("RecordRole"), QStringLiteral("active_frame"));
                enriched.insert(QStringLiteral("SourceFile"), source.fileName());
                QJsonObject definition = makeDefinition(values, enriched, source, groupName,
                                                         tableIndex, rowIndex, false, nullptr,
                                                         &issues);
                if (!definition.isEmpty()) {
                    definition.insert(QStringLiteral("sourceOrder"), definitions.size() + 1);
                    definition.insert(QStringLiteral("sourceRowIndex"), rowIndex);
                    if (!packetId.isEmpty())
                        definition.insert(QStringLiteral("packetBindings"), QJsonArray{QJsonObject{
                            {QStringLiteral("packetId"), packetId},
                            {QStringLiteral("sourceId"), QString{}}}});
                    definitions.append(definition);
                    if (hasPhysicalBitLayout(definition))
                        typeCounts[QStringLiteral("BitField")]++;
                    const QString semanticType = definition.value(
                        QStringLiteral("semanticType")).toString();
                    if (semanticType == QStringLiteral("Enum"))
                        typeCounts[QStringLiteral("Enum")]++;
                }
            }
            ++rowIndex;
        }
        QJsonObject table{
            {QStringLiteral("table_index"), tableIndex},
            {QStringLiteral("subsystem"), groupName},
            {QStringLiteral("headers"), QJsonArray::fromStringList(kLegacyColumns)},
            {QStringLiteral("rows"), rows},
            {QStringLiteral("source_format"), QStringLiteral("TMDisplayLzpXml")},
            {QStringLiteral("sheet_name"), frameDisplayName},
            {QStringLiteral("group_identification"), groupIdentification},
            {QStringLiteral("frame_index"), frameIndex},
            {QStringLiteral("frame_name"), frameName},
            {QStringLiteral("frame_identifier"), frameIdentifier},
            {QStringLiteral("resolved_frame_identifier"), resolvedFrame},
            {QStringLiteral("record_role"), virtualTotal
                ? QStringLiteral("virtual_total") : QStringLiteral("active_frame")}};
        QJsonObject mapping;
        for (int column = 0; column < kLegacyColumns.size(); ++column)
            mapping.insert(kLegacyColumns.at(column), column);
        table.insert(QStringLiteral("header_mapping"), mapping);
        tables.append(table);
        ++tableIndex;
    };

    for (const NestedLegacyGroup& group : groups) {
        const QJsonObject firstRecord = !group.records.isEmpty()
            ? group.records.first()
            : (!group.frames.isEmpty() && !group.frames.first().records.isEmpty()
                ? group.frames.first().records.first() : QJsonObject{});
        const QString groupName = nestedField(
            group.fields, QStringLiteral("GroupName"),
            nestedField(firstRecord, QStringLiteral("GroupName"), source.completeBaseName()));
        if (!groupName.isEmpty() && !packetOrder.contains(groupName))
            packetOrder.append(groupName);
        const QString groupId = nestedField(group.fields, QStringLiteral("GroupIdentification"));
        QString compactGroupId = groupId;
        compactGroupId.remove(QLatin1Char(' '));
        const bool virtualTotal = compactGroupId.compare(
            QStringLiteral("0599"), Qt::CaseInsensitive) == 0;
        int frameIndex = 0;
        for (const NestedLegacyFrame& frame : group.frames) {
            appendFrame(group, frame, frameIndex++, virtualTotal);
        }
        if (group.frames.isEmpty() && !group.records.isEmpty()) {
            NestedLegacyFrame frame;
            frame.records = group.records;
            appendFrame(group, frame, 0, virtualTotal);
        }
    }

    QHash<QString, int> counts;
    for (const QJsonValue& value : definitions) {
        const QString id = value.toObject().value(QStringLiteral("id")).toString();
        if (!id.isEmpty()) counts[id] = counts.value(id, 0) + 1;
    }
    QSet<QString> reported;
    for (const QJsonValue& value : definitions) {
        const QJsonObject current = value.toObject();
        const QString id = current.value(QStringLiteral("id")).toString();
        if (id.isEmpty() || counts.value(id) <= 1 || reported.contains(id)) continue;
        reported.insert(id);
        issues.append(issue(QStringLiteral("error"), QStringLiteral("DUPLICATE_TELEMETRY_ID"),
                            current.value(QStringLiteral("sourceTableIndex")).toInt(),
                            current.value(QStringLiteral("sourceRowIndex")).toInt(),
                            QStringLiteral("ParaCode"),
                            QStringLiteral("遥测 ID %1 在 XML 中重复 %2 次。")
                                .arg(id).arg(counts.value(id))));
    }
    if (virtualRecordCount > 0)
        issues.append(issue(QStringLiteral("warning"), QStringLiteral("LZP_VIRTUAL_TOTAL_PRESERVED"),
                            tables.size() - 1, 0, QStringLiteral("GroupIdentification"),
                            QStringLiteral("05 99 总表中的 %1 条镜像记录已保留在导入草稿，但不参与实时解码。")
                                .arg(virtualRecordCount)));

    const QByteArray digest = QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex();
    const QString now = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    int errorCount = 0;
    int warningCount = 0;
    for (const QJsonValue& value : issues) {
        if (value.toObject().value(QStringLiteral("severity")).toString()
                == QStringLiteral("error")) ++errorCount;
        else if (value.toObject().value(QStringLiteral("severity")).toString()
                     == QStringLiteral("warning")) ++warningCount;
    }
    QJsonArray packetArray;
    for (const QString& packet : packetOrder) packetArray.append(packet);
    const QJsonObject telemetryModel{
        {QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
        {QStringLiteral("offsetBase"), QStringLiteral("packet_start")},
        {QStringLiteral("templates"), QJsonArray{}},
        {QStringLiteral("packets"), routePackets}};
    const int skippedCount = skippedConversionCount(definitions);
    QJsonObject protocol{
        {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
        {QStringLiteral("protocolId"), source.completeBaseName()},
        {QStringLiteral("protocolName"), source.completeBaseName()},
        {QStringLiteral("protocolVersion"), now.left(10)},
        {QStringLiteral("sourceFormat"), QStringLiteral("TMDisplayLzpXml")},
        {QStringLiteral("sourceDocument"), source.fileName()},
        {QStringLiteral("packetOrder"), packetArray},
        {QStringLiteral("telemetry"), definitions}};
    if (!routePackets.isEmpty())
        protocol.insert(QStringLiteral("telemetryModel"), telemetryModel);
    *draft = {
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("draft_id"), QStringLiteral("protocol-lzp-import-%1")
            .arg(QString::fromLatin1(digest.left(16)))},
        {QStringLiteral("status"), QStringLiteral("Draft")},
        {QStringLiteral("confirmed"), false},
        {QStringLiteral("created_at"), now},
        {QStringLiteral("source_document"), source.absoluteFilePath()},
        {QStringLiteral("source_sha256"), QString::fromLatin1(digest)},
        {QStringLiteral("protocol"), protocol},
        {QStringLiteral("tables"), tables},
        {QStringLiteral("issues"), issues},
        {QStringLiteral("statistics"), QJsonObject{
            {QStringLiteral("source_format"), QStringLiteral("TMDisplayLzpXml")},
            {QStringLiteral("recognized_table_count"), tables.size()},
            {QStringLiteral("group_count"), groups.size()},
            {QStringLiteral("frame_count"), tables.size()},
            {QStringLiteral("raw_record_count"), rawRecordCount},
            {QStringLiteral("virtual_total_record_count"), virtualRecordCount},
            {QStringLiteral("telemetry_count"), definitions.size()},
            {QStringLiteral("imported_count"), definitions.size() - skippedCount},
            {QStringLiteral("skipped_count"), skippedCount},
            {QStringLiteral("subsystem_count"), packetOrder.size()},
            {QStringLiteral("scalar_count"), definitions.size()},
            {QStringLiteral("array_count"), 0},
            {QStringLiteral("bitfield_count"), typeCounts.value(QStringLiteral("BitField"))},
            {QStringLiteral("enum_count"), typeCounts.value(QStringLiteral("Enum"))},
            {QStringLiteral("error_count"), errorCount},
            {QStringLiteral("warning_count"), warningCount}}}};
    if (error) error->clear();
    return true;
}

struct SatellitePacket
{
    QString subsystem;
    QString name;
    QString dateTime;
    QString identifier;
    QString length;
    QJsonObject headerValues;
    QJsonObject condition;
    QString conditionError;
    QVector<QJsonObject> records;
};

struct SatelliteCatalogEntry
{
    QString name;
    QString code;
    QString detailDescription;
    QString returnType;
    QString localCode;
    QHash<QString, QString> parameterTypes;
    QSet<QString> optionalParameters;
};

struct SatelliteCatalogs
{
    QHash<QString, SatelliteCatalogEntry> functions;
    QHash<QString, SatelliteCatalogEntry> inputTypes;
    QHash<QString, SatelliteCatalogEntry> calibrations;
};

QString satelliteAttribute(const QXmlStreamAttributes& attributes, const QString& name)
{
    return attributes.value(name).toString().trimmed();
}

QJsonObject satelliteAttributes(const QXmlStreamAttributes& attributes)
{
    QJsonObject result;
    for (const QXmlStreamAttribute& attribute : attributes)
        result.insert(attribute.name().toString(), attribute.value().toString());
    return result;
}

void parseSatelliteSimpleChildren(QXmlStreamReader& xml, QJsonObject* values)
{
    while (xml.readNextStartElement()) {
        const QString name = localName(xml);
        values->insert(name, xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed());
    }
}

void parseSatelliteInputType(QXmlStreamReader& xml, QJsonObject* raw)
{
    const QXmlStreamAttributes attributes = xml.attributes();
    raw->insert(QStringLiteral("InputType"), satelliteAttribute(attributes, QStringLiteral("name")));
    raw->insert(QStringLiteral("InputTypeCode"), satelliteAttribute(attributes, QStringLiteral("code")));
    QJsonObject parameters;
    parseSatelliteSimpleChildren(xml, &parameters);
    if (!parameters.isEmpty()) {
        raw->insert(QStringLiteral("InputTypeParameters"), parameters);
        if (parameters.contains(QStringLiteral("Signbit")))
            raw->insert(QStringLiteral("InputTypeSignbit"),
                        parameters.value(QStringLiteral("Signbit")));
    }
}

void parseSatelliteCalibration(QXmlStreamReader& xml, QJsonObject* raw)
{
    const QXmlStreamAttributes attributes = xml.attributes();
    raw->insert(QStringLiteral("CalibrationName"),
                satelliteAttribute(attributes, QStringLiteral("name")));
    raw->insert(QStringLiteral("CalibrationCode"),
                satelliteAttribute(attributes, QStringLiteral("code")));
    QJsonObject parameters;
    parseSatelliteSimpleChildren(xml, &parameters);
    if (!parameters.isEmpty()) {
        raw->insert(QStringLiteral("CalibrationParameters"), parameters);
        if (parameters.contains(QStringLiteral("CalibrationUnit")))
            raw->insert(QStringLiteral("CalibrationUnit"),
                        parameters.value(QStringLiteral("CalibrationUnit")));
    }
}

void parseSatelliteFunction(QXmlStreamReader& xml, QJsonObject* raw)
{
    const QXmlStreamAttributes attributes = xml.attributes();
    raw->insert(QStringLiteral("TmFuncName"),
                satelliteAttribute(attributes, QStringLiteral("name")));
    QString code = satelliteAttribute(attributes, QStringLiteral("code"));
    QString body;
    QJsonObject parameters;
    QJsonArray order;
    QStringList operands;
    while (!xml.atEnd()) {
        xml.readNext();
        if (xml.isEndElement()) break;
        if (xml.isCharacters()) body += xml.text();
        if (!xml.isStartElement()) continue;
        const QString key = localName(xml);
        const QString text = xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed();
        parameters.insert(key, text);
        order.append(key);
        operands.append(text);
    }
    // Recover an explicit function number from a blank code only when
    // unambiguous. Never infer a conversion from the field type or units.
    if (code.isEmpty()) {
        const auto name = canonicalFunction(raw->value(QStringLiteral("TmFuncName")).toString());
        const auto text = canonicalFunction(body);
        const bool named = isImplementedLegacyFunction(name);
        const bool written = isImplementedLegacyFunction(text);
        if (named && written && name != text) code.clear();
        else if (named || written) code = named ? name : text;
    }
    raw->insert(QStringLiteral("TmFuncCode"), code);
    if (!order.isEmpty()) raw->insert("TmFuncOrder", order);
    raw->insert("TmFuncOperands", operands.join(','));
    raw->insert(QStringLiteral("TmFuncParameters"), parameters);
    for (const QString& key : parameters.keys())
        raw->insert(QStringLiteral("TmFunc.%1").arg(key), parameters.value(key));
}

void parseSatellitePositions(QXmlStreamReader& xml, QJsonObject* raw)
{
    QStringList positions;
    while (xml.readNextStartElement()) {
        if (localName(xml) == QStringLiteral("GetData"))
            positions.append(xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed());
        else
            xml.skipCurrentElement();
    }
    const QString positionText = positions.join(QLatin1Char(','));
    raw->insert(QStringLiteral("ParaPos"), positionText);
    raw->insert(QStringLiteral("PositionText"), positionText);
    raw->insert(QStringLiteral("PositionCount"), positions.size());
}

void parseSatellitePhysics(QXmlStreamReader& xml, QJsonObject* raw)
{
    QStringList meanings;
    while (xml.readNextStartElement()) {
        if (localName(xml) == QStringLiteral("PhysicsDetailList"))
            meanings.append(xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed());
        else
            xml.skipCurrentElement();
    }
    QJsonArray detailList;
    for (const QString& meaning : meanings) detailList.append(meaning);
    raw->insert(QStringLiteral("PhysicsDetailList"), detailList);
    raw->insert(QStringLiteral("PhysicMean"), meanings.join(QLatin1Char(';')));
}

void conditionImportError(QXmlStreamReader& xml, QString* error, const QString& message)
{
    if (error && error->isEmpty())
        *error = QStringLiteral("Condition XML 第 %1 行：%2").arg(xml.lineNumber()).arg(message);
}

bool nextConditionChild(QXmlStreamReader& xml, const QString& endElement,
                        QString* childName, QString* error)
{
    while (!xml.atEnd()) {
        const QXmlStreamReader::TokenType token = xml.readNext();
        if (token == QXmlStreamReader::StartElement) {
            if (childName) *childName = localName(xml);
            return true;
        }
        if (token == QXmlStreamReader::EndElement
            && localName(xml) == endElement) return false;
        if (token == QXmlStreamReader::Characters && !xml.isWhitespace())
            conditionImportError(xml, error,
                QStringLiteral("%1 中出现未标记的文本。 ").arg(endElement));
    }
    return false;
}

QJsonObject parseSatelliteCriterion(QXmlStreamReader& xml, QString* error)
{
    QString telemetryId;
    QString operation;
    QString value;
    QSet<QString> seen;
    QString name;
    while (nextConditionChild(xml, QStringLiteral("Criterion"), &name, error)) {
        if (name != QStringLiteral("Tmpara") && name != QStringLiteral("TmPara")
            && name != QStringLiteral("Operation") && name != QStringLiteral("Value")) {
            conditionImportError(xml, error,
                QStringLiteral("Criterion 中包含未知节点“%1”。").arg(name));
            xml.skipCurrentElement();
            continue;
        }
        const QString key = name == QStringLiteral("TmPara")
            ? QStringLiteral("Tmpara") : name;
        if (seen.contains(key)) {
            conditionImportError(xml, error,
                QStringLiteral("Criterion 重复定义“%1”。").arg(name));
            xml.skipCurrentElement();
            continue;
        }
        seen.insert(key);
        const QString text = xml.readElementText().trimmed();
        if (key == QStringLiteral("Tmpara")) telemetryId = text;
        else if (key == QStringLiteral("Operation")) operation = text;
        else value = text;
    }
    if (!seen.contains(QStringLiteral("Tmpara"))
        || !seen.contains(QStringLiteral("Operation"))
        || !seen.contains(QStringLiteral("Value"))) {
        conditionImportError(xml, error,
            QStringLiteral("Criterion 必须包含 Tmpara、Operation 和 Value。"));
        return {};
    }
    if (operation.trimmed().isEmpty()) {
        conditionImportError(xml, error, QStringLiteral("Criterion 的 Operation 不能为空。"));
        return {};
    }
    QJsonObject condition{{QStringLiteral("kind"), QStringLiteral("criterion")},
                          {QStringLiteral("telemetryId"), telemetryId},
                          {QStringLiteral("operator"), operation},
                          {QStringLiteral("value"), value}};
    QJsonObject normalized;
    QString normalizeError;
    if (!ProtocolCondition::normalize(condition, &normalized, &normalizeError)) {
        conditionImportError(xml, error, normalizeError);
        return {};
    }
    return normalized;
}

QJsonObject parseSatelliteConditionGroup(QXmlStreamReader& xml, const QString& kind,
                                         QString* error)
{
    QJsonArray children;
    const QString endElement = kind == QStringLiteral("any")
        ? QStringLiteral("Ored") : QStringLiteral("Anded");
    QString name;
    while (nextConditionChild(xml, endElement, &name, error)) {
        if (name == QStringLiteral("Criterion")) {
            const QJsonObject child = parseSatelliteCriterion(xml, error);
            if (!child.isEmpty()) children.append(child);
        } else if (name == QStringLiteral("Ored")) {
            const QJsonObject child = parseSatelliteConditionGroup(
                xml, QStringLiteral("any"), error);
            if (!child.isEmpty()) children.append(child);
        } else if (name == QStringLiteral("Anded")) {
            const QJsonObject child = parseSatelliteConditionGroup(
                xml, QStringLiteral("all"), error);
            if (!child.isEmpty()) children.append(child);
        } else {
            conditionImportError(xml, error,
                QStringLiteral("Condition 中包含未知分组或节点“%1”。").arg(name));
            xml.skipCurrentElement();
        }
    }
    if (children.isEmpty()) {
        conditionImportError(xml, error,
            QStringLiteral("%1 分组必须包含至少一个 Criterion 或子分组。")
                .arg(kind == QStringLiteral("any") ? QStringLiteral("Ored")
                                                    : QStringLiteral("Anded")));
        return {};
    }
    if (children.size() == 1) return children.first().toObject();
    QJsonObject group{{QStringLiteral("kind"), kind},
                      {QStringLiteral("children"), children}};
    QJsonObject normalized;
    QString normalizeError;
    if (!ProtocolCondition::normalize(group, &normalized, &normalizeError)) {
        conditionImportError(xml, error, normalizeError);
        return {};
    }
    return normalized;
}

void parseSatelliteCondition(QXmlStreamReader& xml, QJsonObject* condition,
                             QString* error)
{
    QJsonArray children;
    QString name;
    while (nextConditionChild(xml, QStringLiteral("Condition"), &name, error)) {
        if (name == QStringLiteral("Criterion")) {
            const QJsonObject child = parseSatelliteCriterion(xml, error);
            if (!child.isEmpty()) children.append(child);
        } else if (name == QStringLiteral("Ored")) {
            const QJsonObject child = parseSatelliteConditionGroup(
                xml, QStringLiteral("any"), error);
            if (!child.isEmpty()) children.append(child);
        } else if (name == QStringLiteral("Anded")) {
            const QJsonObject child = parseSatelliteConditionGroup(
                xml, QStringLiteral("all"), error);
            if (!child.isEmpty()) children.append(child);
        } else {
            conditionImportError(xml, error,
                QStringLiteral("Condition 中包含未知分组或节点“%1”。").arg(name));
            xml.skipCurrentElement();
        }
    }
    if (children.isEmpty()) {
        if (condition) *condition = QJsonObject{};
        return;
    }
    QJsonObject result;
    if (children.size() == 1) {
        result = children.first().toObject();
    } else {
        result = QJsonObject{{QStringLiteral("kind"), QStringLiteral("all")},
                             {QStringLiteral("children"), children}};
    }
    QJsonObject normalized;
    QString normalizeError;
    if (!ProtocolCondition::normalize(result, &normalized, &normalizeError)) {
        conditionImportError(xml, error, normalizeError);
        return;
    }
    if (condition) *condition = normalized;
}

QJsonObject parseSatelliteTelemetry(QXmlStreamReader& xml, QString* conditionError)
{
    QJsonObject raw;
    while (xml.readNextStartElement()) {
        const QString name = localName(xml);
        if (name == QStringLiteral("Code") || name == QStringLiteral("Name")
            || name == QStringLiteral("Direction") || name == QStringLiteral("OutputType")
            || name == QStringLiteral("TmFuncSpecial") || name == QStringLiteral("Unit")
            || name == QStringLiteral("Range")) {
            raw.insert(name, xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed());
        } else if (name == QStringLiteral("Condition")) {
            QJsonObject condition;
            parseSatelliteCondition(xml, &condition, conditionError);
            if (!condition.isEmpty())
                raw.insert(QStringLiteral("decodeCondition"), condition);
        } else if (name == QStringLiteral("Pos")) {
            parseSatellitePositions(xml, &raw);
        } else if (name == QStringLiteral("InputType")) {
            parseSatelliteInputType(xml, &raw);
        } else if (name == QStringLiteral("Calibration")) {
            parseSatelliteCalibration(xml, &raw);
        } else if (name == QStringLiteral("TmFunc")) {
            parseSatelliteFunction(xml, &raw);
        } else if (name == QStringLiteral("Display")) {
            const QJsonObject attributes = satelliteAttributes(xml.attributes());
            raw.insert(QStringLiteral("Display"),
                       xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed());
            raw.insert(QStringLiteral("DisplayAttributes"), attributes);
        } else if (name == QStringLiteral("PhysicsDetail")) {
            parseSatellitePhysics(xml, &raw);
        } else {
            raw.insert(name, xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed());
        }
    }

    raw.insert(QStringLiteral("ParaCode"), raw.value(QStringLiteral("Code")).toString());
    raw.insert(QStringLiteral("ParaName"), raw.value(QStringLiteral("Name")).toString());
    const QString direction = raw.value(QStringLiteral("Direction")).toString().trimmed();
    if (direction.compare(QStringLiteral("LToH"), Qt::CaseInsensitive) == 0)
        raw.insert(QStringLiteral("BytesOrder"), QStringLiteral("Intel"));
    else if (direction.compare(QStringLiteral("HToL"), Qt::CaseInsensitive) == 0)
        raw.insert(QStringLiteral("BytesOrder"), QStringLiteral("Motorola"));
    else
        raw.insert(QStringLiteral("BytesOrder"), QString{});
    raw.insert(QStringLiteral("DataType"), raw.value(QStringLiteral("OutputType")).toString());
    if (!raw.contains(QStringLiteral("TmFuncCode"))) {
        // Older Satellite XML commonly omits a TmFunc for direct fields.
        // The absence itself means the built-in direct conversion.
        raw.insert(QStringLiteral("TmFuncCode"), QStringLiteral("Func0001"));
        raw.insert(QStringLiteral("TmFuncName"), QStringLiteral("直读"));
    }
    raw.insert(QStringLiteral("FuncStr"), raw.value(QStringLiteral("TmFuncCode")).toString());

    const QString function = canonicalFunction(raw.value(QStringLiteral("TmFuncCode")).toString());
    const QJsonObject parameters = raw.value(QStringLiteral("TmFuncParameters")).toObject();
    QString coefficient;
    if (function == QStringLiteral("Func0005"))
        coefficient = parameters.value(QStringLiteral("加数数组")).toString();
    else if (function == QStringLiteral("Func0006"))
        coefficient = parameters.value(QStringLiteral("减数数组")).toString();
    else if (function == QStringLiteral("Func0007"))
        coefficient = parameters.value(QStringLiteral("乘数数组")).toString();
    else if (function == QStringLiteral("Func0008"))
        coefficient = parameters.value(QStringLiteral("除数数组")).toString();
    else if (function == QStringLiteral("Func0010"))
        coefficient = satelliteLinearCoefficient(parameters, nullptr)
            + QLatin1Char(',') + parameters.value(QStringLiteral("偏移量b")).toString();
    else if (function == QStringLiteral("Func0017"))
        coefficient = parameters.value(QStringLiteral("TMKxxx遥测")).toString()
            + QLatin1Char(',') + parameters.value(QStringLiteral("角度当量系数k")).toString();
    else if (function == QStringLiteral("FuncExpr"))
        coefficient = parameters.value(QStringLiteral("Expression")).toString();
    else if (!parameters.isEmpty()) {
        // Preserve the declared order of unknown operands. QJsonObject alone
        // would sort the keys, reversing some of the original argument lists.
        coefficient = raw.value("TmFuncOperands").toString();
    }
    raw.insert(QStringLiteral("Coeff"), coefficient);
    return raw;
}

void parseSatellitePacket(QXmlStreamReader& xml, const QString& subsystem,
                          QVector<SatellitePacket>* packets)
{
    SatellitePacket packet;
    packet.subsystem = subsystem;
    packet.name = satelliteAttribute(xml.attributes(), QStringLiteral("name"));
    packet.dateTime = satelliteAttribute(xml.attributes(), QStringLiteral("dateTime"));
    while (xml.readNextStartElement()) {
        const QString name = localName(xml);
        if (name == QStringLiteral("TmParas")) {
            while (xml.readNextStartElement()) {
                const QString childName = localName(xml);
                if (childName == QStringLiteral("Tmpara") || childName == QStringLiteral("TmPara"))
                    packet.records.append(parseSatelliteTelemetry(xml, &packet.conditionError));
                else
                    xml.skipCurrentElement();
            }
        } else if (name == QStringLiteral("Condition")) {
            parseSatelliteCondition(xml, &packet.condition, &packet.conditionError);
        } else {
            // HeaderItem.name is the contract. Preserve every simple packet
            // header value here; role interpretation happens after the full
            // TmPktHeader has been read and never depends on Chinese aliases.
            packet.headerValues.insert(name, xml.readElementText(
                QXmlStreamReader::IncludeChildElements).trimmed());
        }
    }
    packets->append(std::move(packet));
}

void parseSatelliteSubsystems(QXmlStreamReader& xml, QVector<SatellitePacket>* packets)
{
    while (xml.readNextStartElement()) {
        if (localName(xml) != QStringLiteral("SubSystem")) {
            xml.skipCurrentElement();
            continue;
        }
        const QString subsystem = satelliteAttribute(xml.attributes(), QStringLiteral("name"));
        while (xml.readNextStartElement()) {
            if (localName(xml) != QStringLiteral("TmPkts")) {
                xml.skipCurrentElement();
                continue;
            }
            while (xml.readNextStartElement()) {
                if (localName(xml) == QStringLiteral("TmPkt"))
                    parseSatellitePacket(xml, subsystem, packets);
                else
                    xml.skipCurrentElement();
            }
        }
    }
}

QString satelliteGroupIdentification(const QString& identifier,
                                     qint64 bitWidth, qint64 startBit)
{
    // The legacy satellite route is specifically the two-byte identifier at
    // packet bit zero. Other layouts use the standard HeaderMatch path below.
    if (bitWidth != 16 || startBit != 0) return {};
    QByteArray bytes;
    if (!PacketIdentifierValue::parse(identifier, bitWidth, &bytes, true)) return {};
    return QStringLiteral("%1 %2")
        .arg(static_cast<quint8>(bytes.at(0)), 2, 16, QLatin1Char('0'))
        .arg(static_cast<quint8>(bytes.at(1)), 2, 16, QLatin1Char('0'))
        .toUpper();
}

qint64 satelliteInteger(const QString& text, bool* ok)
{
    QString normalized = text.trimmed();
    bool localOk = false;
    qint64 value = 0;
    if (normalized.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive))
        value = normalized.mid(2).toLongLong(&localOk, 16);
    else if (QRegularExpression(QStringLiteral("[A-Fa-f]")).match(normalized).hasMatch())
        value = normalized.toLongLong(&localOk, 16);
    else
        value = normalized.toLongLong(&localOk, 10);
    if (ok) *ok = localOk;
    return value;
}

int satelliteLastPosition(const SatellitePacket& packet)
{
    int last = -1;
    for (const QJsonObject& record : packet.records) {
        const QStringList positions = record.value(QStringLiteral("ParaPos"))
            .toString().split(QRegularExpression(QStringLiteral("[,，]")),
                             Qt::SkipEmptyParts);
        for (const QString& position : positions) {
            bool ok = false;
            const int dot = position.indexOf(QLatin1Char('.'));
            const int byte = position.left(dot >= 0 ? dot : position.size())
                .trimmed().toInt(&ok);
            if (ok) last = qMax(last, byte);
        }
    }
    return last;
}

int satelliteDataLength(const SatellitePacket& packet)
{
    bool lengthOk = false;
    const qint64 parsedLength = satelliteInteger(packet.length, &lengthOk);
    const qint64 declaredLastByte = lengthOk ? parsedLength : -1;
    const int positionLastByte = satelliteLastPosition(packet);
    const qint64 lastByte = qMax(declaredLastByte, qint64(positionLastByte));
    return lastByte >= 0 && lastByte <= std::numeric_limits<int>::max() - 7
        ? static_cast<int>(lastByte + 7) : 0;
}

bool satelliteHeaderCanRoute(const QJsonArray& header,
                             const SatellitePacket& packet)
{
    for (const QJsonValue& headerValue : header) {
        const QJsonObject field = headerValue.toObject();
        const QString fieldName = field.value(QStringLiteral("name")).toString().trimmed();
        if (TelemetryProtocolModel::canonicalRole(
                field.value(QStringLiteral("role")).toString(), fieldName)
            != QStringLiteral("packet_identifier")) continue;
        bool widthOk = false;
        bool startOk = false;
        const qint64 width = field.value(QStringLiteral("bitLen")).toString().toLongLong(&widthOk);
        const qint64 start = field.value(QStringLiteral("startBitLocation"))
            .toString().toLongLong(&startOk);
        const QString raw = packet.headerValues.value(fieldName).toString().trimmed();
        QByteArray value;
        if (widthOk && startOk && start >= 0
            && PacketIdentifierValue::parse(raw, width, &value, true)) return true;
    }
    return false;
}

QJsonArray satelliteHeaderMatches(const QJsonArray& headerFields,
                                  const SatellitePacket& packet)
{
    QJsonArray matches;
    for (const QJsonValue& value : headerFields) {
        const QJsonObject field = value.toObject();
        if (field.value(QStringLiteral("role")).toString()
                != QStringLiteral("packet_identifier")) continue;
        const QString name = field.value(QStringLiteral("name")).toString();
        const QString fieldId = field.value(QStringLiteral("id")).toString();
        const qint64 width = field.value(QStringLiteral("width")).toInteger(-1);
        QByteArray identifier;
        if (name.isEmpty() || fieldId.isEmpty() || width <= 0
            || !PacketIdentifierValue::parse(packet.headerValues.value(name).toString(),
                                             width, &identifier, true)) continue;
        matches.append(QJsonObject{
            {QStringLiteral("fieldId"), fieldId},
            {QStringLiteral("value"), PacketIdentifierValue::toJson(identifier)}});
    }
    return matches;
}

void parseSatelliteRevision(QXmlStreamReader& xml, QString* version, QString* date)
{
    while (xml.readNextStartElement()) {
        const QString name = localName(xml);
        const QString value = xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed();
        if (name == QStringLiteral("Version")) *version = value;
        else if (name == QStringLiteral("Date")) *date = value;
    }
}

void parseSatelliteOperators(QXmlStreamReader& xml, QJsonArray* operators)
{
    while (xml.readNextStartElement()) {
        if (localName(xml) != QStringLiteral("Operator")) {
            xml.skipCurrentElement();
            continue;
        }
        operators->append(QJsonObject{
            {QStringLiteral("name"), satelliteAttribute(xml.attributes(), QStringLiteral("name"))},
            {QStringLiteral("desc"), satelliteAttribute(xml.attributes(), QStringLiteral("desc"))}});
        xml.skipCurrentElement();
    }
}

void parseSatelliteHeader(QXmlStreamReader& xml, QJsonArray* header)
{
    while (xml.readNextStartElement()) {
        if (localName(xml) != QStringLiteral("HeaderItem")) {
            xml.skipCurrentElement();
            continue;
        }
        header->append(satelliteAttributes(xml.attributes()));
        xml.skipCurrentElement();
    }
}

void parseSatelliteCatalogParameters(QXmlStreamReader& xml,
                                     SatelliteCatalogEntry* entry)
{
    while (xml.readNextStartElement()) {
        const QString name = localName(xml);
        if (name == QStringLiteral("InputModulu")) {
            const QXmlStreamAttributes attributes = xml.attributes();
            const QString parameterName = satelliteAttribute(
                attributes, QStringLiteral("name"));
            if (!parameterName.isEmpty())
                entry->parameterTypes.insert(parameterName,
                    satelliteAttribute(attributes, QStringLiteral("type")));
            while (xml.readNextStartElement()) {
                if (localName(xml) != QStringLiteral("InputTmPara")) {
                    xml.skipCurrentElement();
                    continue;
                }
                const QXmlStreamAttributes attributes = xml.attributes();
                const QString parameterName = satelliteAttribute(
                    attributes, QStringLiteral("name"));
                if (!parameterName.isEmpty()) {
                    entry->parameterTypes.insert(parameterName,
                        satelliteAttribute(attributes, QStringLiteral("type")));
                    if (satelliteAttribute(attributes, QStringLiteral("optional"))
                            .compare(QStringLiteral("true"), Qt::CaseInsensitive) == 0)
                        entry->optionalParameters.insert(parameterName);
                }
                xml.skipCurrentElement();
            }
        } else if (name == QStringLiteral("InputTmPara")
                   || name == QStringLiteral("Item")) {
            const QXmlStreamAttributes attributes = xml.attributes();
            const QString parameterName = satelliteAttribute(
                attributes, QStringLiteral("name"));
            if (!parameterName.isEmpty()) {
                entry->parameterTypes.insert(parameterName,
                    satelliteAttribute(attributes, QStringLiteral("type")));
                if (satelliteAttribute(attributes, QStringLiteral("optional"))
                        .compare(QStringLiteral("true"), Qt::CaseInsensitive) == 0)
                    entry->optionalParameters.insert(parameterName);
            }
            xml.skipCurrentElement();
        } else {
            xml.skipCurrentElement();
        }
    }
}

SatelliteCatalogEntry parseSatelliteCatalogEntry(QXmlStreamReader& xml)
{
    SatelliteCatalogEntry entry;
    const QXmlStreamAttributes attributes = xml.attributes();
    entry.name = satelliteAttribute(attributes, QStringLiteral("name"));
    entry.code = satelliteAttribute(attributes, QStringLiteral("code"));
    entry.detailDescription = satelliteAttribute(attributes, QStringLiteral("detaildesc"));
    entry.returnType = satelliteAttribute(attributes, QStringLiteral("returnType"));
    entry.localCode = satelliteAttribute(attributes, QStringLiteral("localcode"));
    parseSatelliteCatalogParameters(xml, &entry);
    return entry;
}

void parseSatelliteCatalog(QXmlStreamReader& xml, const QString& entryName,
                           QHash<QString, SatelliteCatalogEntry>* entries,
                           QJsonArray* issues, const QString& catalogName)
{
    while (xml.readNextStartElement()) {
        if (localName(xml) != entryName) {
            xml.skipCurrentElement();
            continue;
        }
        SatelliteCatalogEntry entry = parseSatelliteCatalogEntry(xml);
        if (entryName == QStringLiteral("TmFunc")) entry.code = canonicalFunction(entry.code);
        if (entry.code.isEmpty()) {
            issues->append(issue(QStringLiteral("error"),
                                 QStringLiteral("CATALOG_CODE_MISSING"),
                                 -1, -1, catalogName,
                                 QStringLiteral("%1 目录条目缺少 code。").arg(catalogName)));
            continue;
        }
        if (entries->contains(entry.code)) {
            issues->append(issue(QStringLiteral("error"),
                                 QStringLiteral("CATALOG_CODE_DUPLICATE"),
                                 -1, -1, catalogName,
                                 QStringLiteral("%1 目录 code %2 重复。")
                                     .arg(catalogName, entry.code)));
            continue;
        }
        entries->insert(entry.code, entry);
    }
}

void skipSatellitePlaceholder(QXmlStreamReader& xml, const QString& section,
                              QJsonArray* issues)
{
    static const QSet<QString> emptyFrameZoneTags{
        QStringLiteral("FrameZone"), QStringLiteral("TmParas"), QStringLiteral("TmPara")};
    bool hasUnparsedContent = !xml.attributes().isEmpty();
    int depth = 0;
    while (!xml.atEnd()) {
        const QXmlStreamReader::TokenType token = xml.readNext();
        if (token == QXmlStreamReader::StartElement) {
            ++depth;
            const QString name = localName(xml);
            if (section != QStringLiteral("FrameZones")
                || !emptyFrameZoneTags.contains(name)
                || !xml.attributes().isEmpty())
                hasUnparsedContent = true;
        } else if (token == QXmlStreamReader::EndElement) {
            if (depth == 0 && localName(xml) == section) break;
            depth = qMax(0, depth - 1);
        } else if (token == QXmlStreamReader::Characters && !xml.isWhitespace()) {
            hasUnparsedContent = true;
        }
    }
    if (hasUnparsedContent) {
        issues->append(issue(QStringLiteral("error"),
                             QStringLiteral("SATELLITE_SECTION_UNSUPPORTED"),
                             -1, -1, section,
                             QStringLiteral("Satellite 区段 %1 含有未建模字段。").arg(section)));
    }
}

bool validateSatelliteRecordCatalogs(const QJsonObject& raw,
                                     const SatelliteCatalogs& catalogs,
                                     const QString& telemetryId,
                                     int tableIndex, int rowIndex,
                                     int logicalBits, QJsonArray* issues)
{
    bool valid = true;
    const auto addCatalogError = [&](const QString& code, const QString& field,
                                     const QString& message) {
        issues->append(issue(QStringLiteral("error"), code, tableIndex, rowIndex,
                             field, QStringLiteral("%1（遥测 %2）")
                                 .arg(message, telemetryId)));
        valid = false;
    };
    const QString inputCode = raw.value(QStringLiteral("InputTypeCode")).toString().trimmed();
    if (catalogs.inputTypes.isEmpty()) {
        if (integerType(raw.value(QStringLiteral("InputType")).toString(), logicalBits).isEmpty())
            addCatalogError(QStringLiteral("INPUT_TYPE_UNSUPPORTED"),
                            QStringLiteral("InputType/@name"),
                            QStringLiteral("无 InputTypes 目录时也无法识别输入类型名称 %1。")
                                .arg(raw.value(QStringLiteral("InputType")).toString()));
    } else {
        const auto input = catalogs.inputTypes.constFind(inputCode);
        if (inputCode.isEmpty() || input == catalogs.inputTypes.cend()) {
            addCatalogError(QStringLiteral("INPUT_TYPE_CATALOG_UNKNOWN"),
                            QStringLiteral("InputType/@code"),
                            QStringLiteral("InputType code %1 不在 Satellite 输入类型目录中。")
                                .arg(inputCode));
        } else {
            const QString inputName = raw.value(QStringLiteral("InputType")).toString().trimmed();
            if (input->name != inputName) {
                addCatalogError(QStringLiteral("INPUT_TYPE_CATALOG_MISMATCH"),
                                QStringLiteral("InputType"),
                                QStringLiteral("InputType 名称 %1 与 code %2 的目录名称 %3 不一致。")
                                    .arg(inputName, inputCode, input->name));
            }
            const QJsonObject parameters = raw.value(
                QStringLiteral("InputTypeParameters")).toObject();
            for (auto it = input->parameterTypes.constBegin();
                 it != input->parameterTypes.constEnd(); ++it) {
                const QString value = parameters.value(it.key()).toString().trimmed();
                if (value.isEmpty() && !input->optionalParameters.contains(it.key())) {
                    addCatalogError(QStringLiteral("INPUT_TYPE_PARAMETER_MISSING"),
                                    QStringLiteral("InputType/%1").arg(it.key()),
                                    QStringLiteral("输入类型目录要求参数 %1。").arg(it.key()));
                    continue;
                }
                if (it.key() == QStringLiteral("Signbit") && !value.isEmpty()) {
                    bool signbitOk = false;
                    const int signbit = value.toInt(&signbitOk);
                    if (!signbitOk || logicalBits <= 0 || signbit != logicalBits - 1) {
                        addCatalogError(QStringLiteral("SIGN_BIT_MISMATCH"),
                                        QStringLiteral("InputType/Signbit"),
                                        QStringLiteral("Signbit 必须与逻辑位宽匹配；实际为 %1，位宽为 %2。")
                                            .arg(value).arg(logicalBits));
                    }
                }
            }
        }
    }

    const QString functionCode = canonicalFunction(raw.value(QStringLiteral("TmFuncCode")).toString().trimmed());
    if (functionCode == QStringLiteral("Func0010")) {
        const QJsonObject parameters = raw.value(QStringLiteral("TmFuncParameters")).toObject();
        const QString kText = parameters.value(QStringLiteral("比例系数k")).toString().trimmed();
        const QString k1Text = parameters.value(QStringLiteral("比例系数k1")).toString().trimmed();
        if (!kText.isEmpty() && !k1Text.isEmpty()) {
            QString kError;
            QString k1Error;
            const auto k = constantCoefficient(kText, &kError);
            const auto k1 = constantCoefficient(k1Text, &k1Error);
            if (k && k1 && *k != *k1)
                addCatalogError(QStringLiteral("FUNCTION_PARAMETER_CONFLICT"),
                                QStringLiteral("TmFunc/比例系数k"),
                                QStringLiteral("比例系数k 与 比例系数k1 的数值不同。"));
        }
    }
    if (functionCode.isEmpty()) {
        addCatalogError(QStringLiteral("FUNCTION_CODE_MISSING"),
                        QStringLiteral("TmFunc/@code"),
                        QStringLiteral("换算函数 code 缺失。"));
    } else if (!isImplementedLegacyFunction(functionCode)) {
        // The XML adapter will retain this field in the editable draft and
        // emit a skip warning once its full position and identity are known.
    } else if (!catalogs.functions.isEmpty()) {
        const auto function = catalogs.functions.constFind(functionCode);
        if (function == catalogs.functions.cend()) {
            addCatalogError(QStringLiteral("FUNCTION_CATALOG_UNKNOWN"),
                            QStringLiteral("TmFunc/@code"),
                            QStringLiteral("换算函数 code %1 不在 Satellite 函数目录中。")
                                .arg(functionCode));
        } else {
            const QJsonObject parameters = raw.value(
                QStringLiteral("TmFuncParameters")).toObject();
            const bool linearFunction = functionCode == QStringLiteral("Func0010");
            const bool hasK = !parameters.value(QStringLiteral("比例系数k"))
                .toString().trimmed().isEmpty();
            const bool hasK1 = !parameters.value(QStringLiteral("比例系数k1"))
                .toString().trimmed().isEmpty();
            for (auto it = function->parameterTypes.constBegin();
                 it != function->parameterTypes.constEnd(); ++it) {
                const bool kAliasPresent = linearFunction
                    && (it.key() == QStringLiteral("比例系数k")
                        || it.key() == QStringLiteral("比例系数k1"))
                    && (hasK || hasK1);
                if (!parameters.value(it.key()).toString().trimmed().isEmpty()
                    || kAliasPresent) continue;
                if (!function->optionalParameters.contains(it.key())) {
                    addCatalogError(QStringLiteral("FUNCTION_PARAMETER_MISSING"),
                                    QStringLiteral("TmFunc/%1").arg(it.key()),
                                    QStringLiteral("函数目录要求参数 %1。").arg(it.key()));
                }
            }
            for (auto it = parameters.constBegin(); it != parameters.constEnd(); ++it) {
                const bool kAlias = linearFunction
                    && (it.key() == QStringLiteral("比例系数k")
                        || it.key() == QStringLiteral("比例系数k1"))
                    && (function->parameterTypes.contains(QStringLiteral("比例系数k"))
                        || function->parameterTypes.contains(QStringLiteral("比例系数k1")));
                if (!function->parameterTypes.contains(it.key()) && !kAlias) {
                    addCatalogError(QStringLiteral("FUNCTION_PARAMETER_UNDECLARED"),
                                    QStringLiteral("TmFunc/%1").arg(it.key()),
                                    QStringLiteral("函数目录没有声明参数 %1。").arg(it.key()));
                }
            }
        }
    }

    const QString calibrationCode = raw.value(QStringLiteral("CalibrationCode")).toString().trimmed();
    if (!calibrationCode.isEmpty()) {
        const auto calibration = catalogs.calibrations.constFind(calibrationCode);
        if (catalogs.calibrations.isEmpty()
            || calibration == catalogs.calibrations.cend()) {
            addCatalogError(QStringLiteral("CALIBRATION_CATALOG_UNKNOWN"),
                            QStringLiteral("Calibration/@code"),
                            QStringLiteral("Calibration code %1 不在 Satellite 校准目录中。")
                                .arg(calibrationCode));
        } else {
            const QJsonObject parameters = raw.value(
                QStringLiteral("CalibrationParameters")).toObject();
            for (auto it = calibration->parameterTypes.constBegin();
                 it != calibration->parameterTypes.constEnd(); ++it) {
                if (!parameters.value(it.key()).toString().trimmed().isEmpty()) continue;
                if (!calibration->optionalParameters.contains(it.key())) {
                    addCatalogError(QStringLiteral("CALIBRATION_PARAMETER_MISSING"),
                                    QStringLiteral("Calibration/%1").arg(it.key()),
                                    QStringLiteral("校准目录要求参数 %1。").arg(it.key()));
                }
            }
        }
    }
    return valid;
}

bool applySatelliteCalibration(QJsonObject* definition, const QJsonObject& raw,
                               int tableIndex, int rowIndex, QJsonArray* issues)
{
    const QString text = raw.value(QStringLiteral("CalibrationUnit")).toString().trimmed();
    if (text.isEmpty()) return true;
    bool ok = false;
    QString normalizedText = text;
    const double factor = normalizedText.replace(QLatin1Char('E'), QLatin1Char('e')).toDouble(&ok);
    if (!ok) {
        issues->append(issue(QStringLiteral("error"),
                             QStringLiteral("SATELLITE_CALIBRATION_INVALID"), tableIndex,
                             rowIndex, QStringLiteral("CalibrationUnit"),
                             QStringLiteral("CalibrationUnit 不是数字：%1").arg(text),
                             QStringLiteral("请提供有效数值系数后重新导入。")));
        return false;
    }

    QJsonObject conversion = definition->value(QStringLiteral("conversion")).toObject();
    QJsonObject formula = conversion.value(QStringLiteral("formula")).toObject();
    if (!formula.isEmpty()
        && formula.value(QStringLiteral("type")).toString()
                   == QStringLiteral("ArithmeticExpression")) {
        const QString expression = formula.value(QStringLiteral("expression")).toString();
        formula.insert(QStringLiteral("expression"),
                       QStringLiteral("(%1) * %2").arg(expression).arg(
                           QString::number(factor, 'g', 17)));
        conversion.insert(QStringLiteral("formula"), formula);
    } else {
        const double currentScale = conversion.value(QStringLiteral("scale")).isDouble()
            ? conversion.value(QStringLiteral("scale")).toDouble() : 1.0;
        const double scaled = currentScale * factor;
        if (scaled != 1.0) conversion.insert(QStringLiteral("scale"), scaled);
        else conversion.remove(QStringLiteral("scale"));
    }
    if (!conversion.isEmpty())
        definition->insert(QStringLiteral("conversion"), conversion);
    return true;
}

} // namespace

bool LegacyXmlProtocolImporter::importFile(const QString& filePath, QJsonObject* draft,
                                            QString* error)
{
    if (!draft) {
        if (error) *error = QStringLiteral("XML 导入输出参数不能为空。");
        return false;
    }
    const QFileInfo sourceInfo(filePath);
    if (!sourceInfo.isFile()) {
        if (error) *error = QStringLiteral("XML file not found: %1").arg(filePath);
        return false;
    }
    const QString suffix = sourceInfo.suffix();
    if (suffix.compare(QStringLiteral("xml"), Qt::CaseInsensitive) != 0
        && suffix.compare(QStringLiteral("lzp"), Qt::CaseInsensitive) != 0) {
        if (error) *error = QStringLiteral("Only .xml/.lzp files are supported");
        return false;
    }
    QFile file(sourceInfo.absoluteFilePath());
    if (!file.open(QIODevice::ReadOnly)) {
        if (error) *error = QStringLiteral("无法读取 XML：%1").arg(file.errorString());
        return false;
    }
    const QByteArray bytes = file.readAll();
    file.close();
    const QByteArray digest = QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex();
    QXmlStreamReader xml(bytes);
    if (!xml.readNextStartElement()) {
        if (error) *error = QStringLiteral("XML 不包含根节点。");
        return false;
    }
    if (localName(xml) != QStringLiteral("CRecordDB")) {
        if (error) *error = QStringLiteral("TMDisplay XML 根节点必须是 CRecordDB");
        return false;
    }

    // TMDisplay LZP databases keep the route envelope on CGroupInfo and
    // CFrameDataInfo, not on each CRecordInfo.  Parse that hierarchy before
    // falling back to the older flat CRecordDB representation.
    bool nestedHandled = false;
    if (!importNestedLegacyXml(bytes, sourceInfo, draft, error, &nestedHandled)) return false;
    if (nestedHandled) return true;

    QJsonArray issues;
    QJsonArray definitions;
    QVector<QString> groupOrder;
    QHash<QString, int> groupIndices;
    QVector<QJsonArray> groupRows;
    QVector<int> groupRowCounts;
    QHash<QString, int> groupOrders;
    while (!xml.atEnd()) {
        if (xml.readNext() != QXmlStreamReader::StartElement
            || localName(xml) != QStringLiteral("CRecordInfo")) continue;
        const QJsonObject raw = parseRecord(xml);
        const QJsonObject values = valuesForColumns(raw);
        QString subsystem = raw.value(QStringLiteral("GroupName")).toString().trimmed();
        if (subsystem.isEmpty()) subsystem = sourceInfo.completeBaseName();
        int tableIndex = groupIndices.value(subsystem, -1);
        if (tableIndex < 0) {
            tableIndex = groupOrder.size();
            groupIndices.insert(subsystem, tableIndex);
            groupOrder.append(subsystem);
            groupRows.append(QJsonArray{});
            groupRowCounts.append(0);
        }
        const int rowIndex = groupOrders.value(subsystem, 0);
        QJsonObject row{
            {QStringLiteral("row_index"), rowIndex},
            {QStringLiteral("cells"), QJsonArray{values.value(QStringLiteral("ParaCode")),
                values.value(QStringLiteral("ParaName")), values.value(QStringLiteral("ParaPos")),
                values.value(QStringLiteral("BytesOrder")), values.value(QStringLiteral("PhysicMean")),
                values.value(QStringLiteral("InputType")), values.value(QStringLiteral("DataType")),
                values.value(QStringLiteral("FuncStr")), values.value(QStringLiteral("Coeff"))}},
            {QStringLiteral("values"), diagnosticValues(values, raw)}};
        groupRows[tableIndex].append(row);
        groupRowCounts[tableIndex] = rowIndex + 1;
        groupOrders.insert(subsystem, rowIndex + 1);
        QJsonObject definition = makeDefinition(values, raw, sourceInfo, subsystem,
                                                 tableIndex, rowIndex, false, nullptr, &issues);
        if (!definition.isEmpty()) {
            definition.insert(QStringLiteral("sourceOrder"), rowIndex + 1);
            definition.insert(QStringLiteral("sourceRowIndex"), rowIndex);
            definitions.append(definition);
        }
    }
    if (xml.hasError()) {
        if (error) *error = QStringLiteral("XML 语法错误（第 %1 行，第 %2 列）：%3")
            .arg(xml.lineNumber()).arg(xml.columnNumber()).arg(xml.errorString());
        return false;
    }

    QHash<QString, int> counts;
    for (const QJsonValue& value : definitions) {
        const QString id = value.toObject().value(QStringLiteral("id")).toString();
        if (!id.isEmpty()) counts[id] = counts.value(id, 0) + 1;
    }
    QSet<QString> reportedDuplicateIds;
    for (const QJsonValue& value : definitions) {
        const QJsonObject current = value.toObject();
        const QString id = current.value(QStringLiteral("id")).toString();
        if (id.isEmpty() || counts.value(id) <= 1 || reportedDuplicateIds.contains(id)) continue;
        reportedDuplicateIds.insert(id);
        issues.append(issue(QStringLiteral("error"), QStringLiteral("DUPLICATE_TELEMETRY_ID"),
                            current.value(QStringLiteral("sourceTableIndex")).toInt(),
                            current.value(QStringLiteral("sourceRowIndex")).toInt(),
                            QStringLiteral("ParaCode"),
                            QStringLiteral("遥测 ID %1 在 XML 中重复 %2 次。")
                                .arg(id).arg(counts.value(id))));
    }

    QJsonArray tables;
    for (int index = 0; index < groupOrder.size(); ++index) {
        const QString subsystem = groupOrder.at(index);
        QJsonObject table{
            {QStringLiteral("table_index"), index},
            {QStringLiteral("subsystem"), subsystem},
            {QStringLiteral("headers"), QJsonArray::fromStringList(kLegacyColumns)},
            {QStringLiteral("header_mapping"), QJsonObject{}},
            {QStringLiteral("rows"), groupRows.at(index)},
            {QStringLiteral("source_format"), QStringLiteral("TMDisplayLegacyXml")},
            {QStringLiteral("sheet_name"), subsystem}};
        QJsonObject headerMapping;
        for (int column = 0; column < kLegacyColumns.size(); ++column)
            headerMapping.insert(kLegacyColumns.at(column), column);
        table.insert(QStringLiteral("header_mapping"), headerMapping);
        tables.append(table);
    }

    const QString now = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    QHash<QString, int> typeCounts;
    for (const QJsonValue& value : definitions) {
        const QJsonObject definition = value.toObject();
        if (hasPhysicalBitLayout(definition))
            typeCounts[QStringLiteral("BitField")]++;
        const QString semanticType = definition.value(QStringLiteral("semanticType")).toString();
        if (semanticType == QStringLiteral("Enum"))
            typeCounts[QStringLiteral("Enum")]++;
    }
    int errorCount = 0;
    int warningCount = 0;
    for (const QJsonValue& value : issues) {
        if (value.toObject().value(QStringLiteral("severity")).toString()
                == QStringLiteral("error")) ++errorCount;
        else if (value.toObject().value(QStringLiteral("severity")).toString()
                     == QStringLiteral("warning")) ++warningCount;
    }
    QJsonArray packetOrder;
    for (const QString& subsystem : groupOrder) packetOrder.append(subsystem);
    const QString sourceName = sourceInfo.fileName();
    const int skippedCount = skippedConversionCount(definitions);
    const QJsonObject protocol{
        {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
        {QStringLiteral("protocolName"), sourceInfo.completeBaseName()},
        {QStringLiteral("protocolVersion"), now.left(10)},
        {QStringLiteral("sourceDocument"), sourceName},
        {QStringLiteral("packetOrder"), packetOrder},
        {QStringLiteral("telemetry"), definitions}};
    *draft = {
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("draft_id"), QStringLiteral("protocol-xml-import-%1")
            .arg(QString::fromLatin1(digest.left(16)))},
        {QStringLiteral("status"), QStringLiteral("Draft")},
        {QStringLiteral("confirmed"), false},
        {QStringLiteral("created_at"), now},
        {QStringLiteral("source_document"), sourceInfo.absoluteFilePath()},
        {QStringLiteral("source_sha256"), QString::fromLatin1(digest)},
        {QStringLiteral("protocol"), protocol},
        {QStringLiteral("tables"), tables},
        {QStringLiteral("issues"), issues},
        {QStringLiteral("statistics"), QJsonObject{
            {QStringLiteral("source_format"), QStringLiteral("TMDisplayLegacyXml")},
            {QStringLiteral("recognized_table_count"), groupOrder.size()},
            {QStringLiteral("telemetry_count"), definitions.size()},
            {QStringLiteral("imported_count"), definitions.size() - skippedCount},
            {QStringLiteral("skipped_count"), skippedCount},
            {QStringLiteral("subsystem_count"), groupOrder.size()},
            {QStringLiteral("scalar_count"), definitions.size()},
            {QStringLiteral("array_count"), 0},
            {QStringLiteral("bitfield_count"), typeCounts.value(QStringLiteral("BitField"))},
            {QStringLiteral("enum_count"), typeCounts.value(QStringLiteral("Enum"))},
            {QStringLiteral("planned_count"), 0},
            {QStringLiteral("error_count"), errorCount},
            {QStringLiteral("warning_count"), warningCount}}}};
    if (error) error->clear();
    return true;
}

bool LegacyXmlProtocolImporter::importSatelliteFile(const QString& filePath,
                                                    QJsonObject* draft, QString* error)
{
    if (!draft) {
        if (error) *error = QStringLiteral("XML 导入输出参数不能为空。");
        return false;
    }
    const QFileInfo sourceInfo(filePath);
    if (!sourceInfo.isFile()) {
        if (error) *error = QStringLiteral("XML file not found: %1").arg(filePath);
        return false;
    }
    QFile file(sourceInfo.absoluteFilePath());
    if (!file.open(QIODevice::ReadOnly)) {
        if (error) *error = QStringLiteral("无法读取 XML：%1").arg(file.errorString());
        return false;
    }
    const QByteArray bytes = file.readAll();
    file.close();
    const QByteArray digest = QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex();
    QXmlStreamReader xml(bytes);
    if (!xml.readNextStartElement()) {
        if (error) *error = QStringLiteral("XML 不包含根节点。");
        return false;
    }
    if (localName(xml) != QStringLiteral("Satellite")) {
        if (error) *error = QStringLiteral("Satellite XML 根节点必须是 Satellite");
        return false;
    }

    const QJsonObject rootAttributes = satelliteAttributes(xml.attributes());
    QString revisionVersion;
    QString revisionDate;
    QJsonArray issues;
    QJsonArray operators;
    QJsonArray frameHeader;
    QVector<SatellitePacket> packets;
    SatelliteCatalogs catalogs;
    while (xml.readNextStartElement()) {
        const QString name = localName(xml);
        if (name == QStringLiteral("Revision"))
            parseSatelliteRevision(xml, &revisionVersion, &revisionDate);
        else if (name == QStringLiteral("Operators"))
            parseSatelliteOperators(xml, &operators);
        else if (name == QStringLiteral("TmPktHeader"))
            parseSatelliteHeader(xml, &frameHeader);
        else if (name == QStringLiteral("SubSystems"))
            parseSatelliteSubsystems(xml, &packets);
        else if (name == QStringLiteral("TmFuncs"))
            parseSatelliteCatalog(xml, QStringLiteral("TmFunc"),
                                  &catalogs.functions, &issues,
                                  QStringLiteral("TmFuncs"));
        else if (name == QStringLiteral("InputTypes"))
            parseSatelliteCatalog(xml, QStringLiteral("InputType"),
                                  &catalogs.inputTypes, &issues,
                                  QStringLiteral("InputTypes"));
        else if (name == QStringLiteral("Calibrations"))
            parseSatelliteCatalog(xml, QStringLiteral("Calibration"),
                                  &catalogs.calibrations, &issues,
                                  QStringLiteral("Calibrations"));
        else if (name == QStringLiteral("TmFrames")
                 || name == QStringLiteral("FrameZones"))
            skipSatellitePlaceholder(xml, name, &issues);
        else {
            issues.append(issue(QStringLiteral("error"),
                                QStringLiteral("SATELLITE_SECTION_UNSUPPORTED"),
                                -1, -1, name,
                                QStringLiteral("Satellite 根节点包含未支持的区段“%1”。")
                                    .arg(name)));
            xml.skipCurrentElement();
        }
    }
    for (int index = 0; index < packets.size(); ++index) {
        if (!packets.at(index).conditionError.isEmpty()) {
            issues.append(issue(QStringLiteral("error"), QStringLiteral("PROTOCOL_CONDITION_INVALID"),
                                index, -1, QStringLiteral("Condition"),
                                QStringLiteral("第 %1 个遥测包的条件无效：%2")
                                    .arg(index + 1).arg(packets.at(index).conditionError)));
        }
    }
    if (xml.hasError()) {
        if (error) *error = QStringLiteral("Satellite XML 语法错误（第 %1 行，第 %2 列）：%3")
            .arg(xml.lineNumber()).arg(xml.columnNumber()).arg(xml.errorString());
        return false;
    }

    const bool unboundLayout = frameHeader.isEmpty() && rootAttributes.value("vtsuiteLayout") == "unbound";
    for (SatellitePacket& packet : packets) {
        for (const QJsonValue& value : frameHeader) {
            const QJsonObject field = value.toObject();
            const QString name = field.value(QStringLiteral("name")).toString().trimmed();
            const QString role = TelemetryProtocolModel::canonicalRole(
                field.value(QStringLiteral("role")).toString(), name);
            const QString fieldValue = packet.headerValues.value(name).toString().trimmed();
            if (role == QStringLiteral("packet_identifier")) packet.identifier = fieldValue;
            else if (role == QStringLiteral("packet_length")) packet.length = fieldValue;
        }
        // Some supported Satellite exports carry the CCSDS length value in
        // each TmPkt but omit its HeaderItem from TmPktHeader. Preserve that
        // explicit envelope value instead of inferring a shorter payload.
        for (auto it = packet.headerValues.constBegin(); it != packet.headerValues.constEnd(); ++it) {
            const QString role = TelemetryProtocolModel::canonicalRole(it.key(), it.key());
            if (packet.identifier.isEmpty() && role == QStringLiteral("packet_identifier"))
                packet.identifier = it.value().toString().trimmed();
            else if (packet.length.isEmpty() && role == QStringLiteral("packet_length"))
                packet.length = it.value().toString().trimmed();
        }
    }

    QJsonArray definitions;
    QJsonArray tables;
    QJsonArray packetOrder;
    QJsonArray routePackets;
    QVector<bool> packetRouteAccepted;
    QHash<QString, int> typeCounts;
    int sourceOrder = 0;
    int emptyRecordCount = 0;
    for (int packetIndex = 0; packetIndex < packets.size(); ++packetIndex) {
        const SatellitePacket& packet = packets.at(packetIndex);
        const QString packetGroup = packet.name.trimmed().isEmpty()
            ? packet.subsystem.trimmed() : packet.name.trimmed();
        if (!packetGroup.isEmpty() && !packetOrder.contains(packetGroup))
            packetOrder.append(packetGroup);
        QJsonArray rows;
        int rowIndex = 0;
        const QJsonObject identifierField = [&frameHeader] {
            for (const QJsonValue& value : frameHeader) {
                const QJsonObject field = value.toObject();
                const QString name = field.value(QStringLiteral("name")).toString().trimmed();
                if (TelemetryProtocolModel::canonicalRole(
                        field.value(QStringLiteral("role")).toString(), name)
                    == QStringLiteral("packet_identifier")) return field;
            }
            return QJsonObject{};
        }();
        bool identifierWidthOk = false;
        bool identifierStartOk = false;
        const qint64 identifierWidth = identifierField.value(
            QStringLiteral("bitLen")).toString().toLongLong(&identifierWidthOk);
        const qint64 identifierStart = identifierField.value(
            QStringLiteral("startBitLocation")).toString().toLongLong(&identifierStartOk);
        const QString groupIdentification = identifierWidthOk && identifierStartOk
            ? satelliteGroupIdentification(packet.identifier, identifierWidth, identifierStart)
            : QString{};
        const int dataLength = satelliteDataLength(packet);
        const bool satelliteRouteValid = !packetGroup.isEmpty()
            && !groupIdentification.isEmpty() && dataLength > 0;
        const bool headerRouteValid = !packetGroup.isEmpty()
            && satelliteHeaderCanRoute(frameHeader, packet);
        const bool packetRouteValid = satelliteRouteValid || headerRouteValid;
        if (!packetRouteValid && !unboundLayout) {
            issues.append(issue(QStringLiteral("error"),
                                QStringLiteral("SATELLITE_PACKET_ROUTE_INVALID"),
                                packetIndex, -1, QStringLiteral("TmPkt"),
                                QStringLiteral("分包“%1”的包识别字段“%2”（%3 bit，起始 bit %4）值“%5”无效，"
                                               "或分包名称/数据布局不可用。请检查 HeaderItem 与对应字段值。")
                                    .arg(packetGroup, identifierField.value(QStringLiteral("name")).toString())
                                    .arg(identifierWidth).arg(identifierStart)
                                    .arg(packet.headerValues.value(identifierField.value(
                                        QStringLiteral("name")).toString()).toString())));
        }
        QString compactGroupIdentification = groupIdentification;
        compactGroupIdentification.remove(QLatin1Char(' '));
        routePackets.append(satelliteRouteValid ? QJsonObject{
            {QStringLiteral("kind"), QStringLiteral("satellite_packet")},
            {QStringLiteral("groupIdHex"), compactGroupIdentification},
            {QStringLiteral("selectorKind"), QStringLiteral("satellite_packet_index")},
            {QStringLiteral("selectorValue"), packetIndex},
            {QStringLiteral("dataLength"), dataLength}} : QJsonObject{});
        packetRouteAccepted.append(packetRouteValid);
        for (const QJsonObject& sourceRecord : packet.records) {
            const QJsonObject& raw = sourceRecord;
            const QJsonObject values = valuesForColumns(raw);
            const QString telemetryId = values.value(QStringLiteral("ParaCode")).toString().trimmed();
            if (telemetryId.isEmpty()) {
                ++emptyRecordCount;
                ++rowIndex;
                continue;
            }
            rows.append(QJsonObject{
                {QStringLiteral("row_index"), rowIndex},
                {QStringLiteral("cells"), QJsonArray{
                    values.value(QStringLiteral("ParaCode")),
                    values.value(QStringLiteral("ParaName")),
                    values.value(QStringLiteral("ParaPos")),
                    values.value(QStringLiteral("BytesOrder")),
                    values.value(QStringLiteral("PhysicMean")),
                    values.value(QStringLiteral("InputType")),
                    values.value(QStringLiteral("DataType")),
                    values.value(QStringLiteral("FuncStr")),
                    values.value(QStringLiteral("Coeff"))}},
                {QStringLiteral("values"), diagnosticValues(values, raw)}});

            QJsonObject definition = makeDefinition(values, raw, sourceInfo, packetGroup,
                packetIndex, rowIndex, true, &catalogs, &issues);
            if (!definition.isEmpty()) {
                // Failed calibration remains an editable import row and an Error.
                applySatelliteCalibration(&definition, raw, packetIndex, rowIndex, &issues);
                definition.insert(QStringLiteral("sourceOrder"), ++sourceOrder);
                definition.insert(QStringLiteral("sourceRowIndex"), rowIndex);
                if (hasPhysicalBitLayout(definition))
                    typeCounts[QStringLiteral("BitField")]++;
                const QString semanticType = definition.value(
                    QStringLiteral("semanticType")).toString();
                if (semanticType == QStringLiteral("Enum"))
                    typeCounts[QStringLiteral("Enum")]++;
                definitions.append(definition);
            }
            ++rowIndex;
        }

        QJsonObject table{
            {QStringLiteral("table_index"), packetIndex},
            {QStringLiteral("subsystem"), packetGroup},
            {QStringLiteral("headers"), QJsonArray::fromStringList(kLegacyColumns)},
            {QStringLiteral("rows"), rows},
            {QStringLiteral("source_format"), QStringLiteral("SatelliteXml")},
            {QStringLiteral("sheet_name"), packet.name},
            {QStringLiteral("packet_name"), packet.name},
            {QStringLiteral("packet_identifier"), packet.identifier},
            {QStringLiteral("packet_length"), packet.length},
            {QStringLiteral("packet_date_time"), packet.dateTime}};
        QJsonObject headerMapping;
        for (int column = 0; column < kLegacyColumns.size(); ++column)
            headerMapping.insert(kLegacyColumns.at(column), column);
        table.insert(QStringLiteral("header_mapping"), headerMapping);
        tables.append(table);
    }

    QHash<QString, int> counts;
    for (const QJsonValue& value : definitions) {
        const QString id = value.toObject().value(QStringLiteral("id")).toString();
        if (!id.isEmpty()) counts[id] = counts.value(id, 0) + 1;
    }
    QSet<QString> reportedDuplicateIds;
    for (const QJsonValue& value : definitions) {
        const QJsonObject definition = value.toObject();
        const QString id = definition.value(QStringLiteral("id")).toString();
        if (id.isEmpty() || counts.value(id) <= 1 || reportedDuplicateIds.contains(id)) continue;
        reportedDuplicateIds.insert(id);
        issues.append(issue(QStringLiteral("error"), QStringLiteral("DUPLICATE_TELEMETRY_ID"),
                            definition.value(QStringLiteral("sourceTableIndex")).toInt(),
                            definition.value(QStringLiteral("sourceRowIndex")).toInt(),
                            QStringLiteral("Code"),
                            QStringLiteral("遥测 ID %1 在 Satellite XML 中重复 %2 次。")
                                .arg(id).arg(counts.value(id))));
    }

    const QString protocolId = rootAttributes.value(QStringLiteral("code")).toString().trimmed()
        .isEmpty() ? rootAttributes.value(QStringLiteral("name_code")).toString().trimmed()
                   : rootAttributes.value(QStringLiteral("code")).toString().trimmed();
    const QString resolvedProtocolId = protocolId.isEmpty()
        ? rootAttributes.value(QStringLiteral("name")).toString().trimmed()
        : protocolId;
    const QString protocolName = rootAttributes.value(QStringLiteral("name")).toString().trimmed()
        .isEmpty() ? resolvedProtocolId : rootAttributes.value(QStringLiteral("name")).toString().trimmed();
    const QString now = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    Q_UNUSED(operators);
    QJsonObject headerModel = TelemetryProtocolModel::legacyHeaderModel(
        frameHeader, QJsonArray{}, resolvedProtocolId);
    const QJsonArray headerTemplates = headerModel.value(QStringLiteral("templates")).toArray();
    const QJsonArray headerFields = headerTemplates.isEmpty() ? QJsonArray{}
        : headerTemplates.first().toObject().value(QStringLiteral("fields")).toArray();
    QJsonArray templatePacketValues;
    for (const SatellitePacket& packet : packets) {
        const QString packetName = packet.name.trimmed().isEmpty()
            ? packet.subsystem.trimmed() : packet.name.trimmed();
        // Build typed header matches from the exact HeaderItem widths. This
        // keeps unprefixed fixed-width hexadecimal identifiers such as
        // 464B444A from being interpreted as decimal text.
        QJsonObject packetValue{{QStringLiteral("name"), packetName},
                                {QStringLiteral("match"),
                                 satelliteHeaderMatches(headerFields, packet)}};
        if (!packet.condition.isEmpty())
            packetValue.insert(QStringLiteral("condition"), packet.condition);
        const int packetIndex = templatePacketValues.size();
        if (packetIndex < routePackets.size()
            && !routePackets.at(packetIndex).toObject().isEmpty())
            packetValue.insert(QStringLiteral("route"), routePackets.at(packetIndex));
        templatePacketValues.append(packetValue);
    }
    bool hasSatelliteApidLengthEnvelope = false;
    bool hasSixBytePacketIdentity = false;
    for (const QJsonValue& headerValue : frameHeader) {
        const QJsonObject field = headerValue.toObject();
        const QString name = field.value(QStringLiteral("name")).toString().trimmed();
        if (TelemetryProtocolModel::canonicalRole(
                field.value(QStringLiteral("role")).toString(), name)
            != QStringLiteral("packet_identifier")) continue;
        bool widthOk = false;
        bool startOk = false;
        const qint64 width = field.value(QStringLiteral("bitLen")).toString().toLongLong(&widthOk);
        const qint64 start = field.value(QStringLiteral("startBitLocation"))
            .toString().toLongLong(&startOk);
        hasSixBytePacketIdentity = widthOk && startOk && width == 16 && start == 0;
        break;
    }
    if (hasSixBytePacketIdentity) {
        for (const SatellitePacket& packet : packets) {
            bool lengthOk = false;
            const qint64 length = satelliteInteger(packet.length, &lengthOk);
            hasSatelliteApidLengthEnvelope = hasSatelliteApidLengthEnvelope
                || (lengthOk && length > 0);
        }
    }
    if (hasSixBytePacketIdentity && hasSatelliteApidLengthEnvelope) {
        QJsonArray templates = headerModel.value(QStringLiteral("templates")).toArray();
        if (!templates.isEmpty()) {
            QJsonObject packetTemplate = templates.first().toObject();
            QJsonObject payload = packetTemplate.value(QStringLiteral("payload")).toObject();
            const qint64 currentOffset = payload.value(QStringLiteral("offsetBit")).toInteger(0);
            if (currentOffset < 48) {
                payload.insert(QStringLiteral("offsetBit"), 48);
                packetTemplate.insert(QStringLiteral("payload"), payload);
                templates.replace(0, packetTemplate);
                headerModel.insert(QStringLiteral("templates"), templates);
            }
        }
    }
    // The newer three-word layout has a 32-bit packet identifier at bit 32
    // and a 32-bit length field at bit 64. Its length interpretation is not
    // confirmed by a captured packet yet. Persist the location and width as
    // usual, while explicitly keeping the value's meaning pending.
    {
        QJsonArray templates = headerModel.value(QStringLiteral("templates")).toArray();
        if (!templates.isEmpty()) {
            QJsonObject packetTemplate = templates.first().toObject();
            QJsonArray fields = packetTemplate.value(QStringLiteral("fields")).toArray();
            bool has32BitIdentifierAt32 = false;
            for (const QJsonValue& value : fields) {
                const QJsonObject field = value.toObject();
                has32BitIdentifierAt32 = has32BitIdentifierAt32
                    || (field.value(QStringLiteral("role")).toString()
                            == QStringLiteral("packet_identifier")
                        && field.value(QStringLiteral("startBit")).toInteger() == 32
                        && field.value(QStringLiteral("width")).toInteger() == 32);
            }
            bool markedLength = false;
            for (int index = 0; index < fields.size(); ++index) {
                QJsonObject field = fields.at(index).toObject();
                if (has32BitIdentifierAt32
                    && field.value(QStringLiteral("role")).toString()
                        == QStringLiteral("packet_length")
                    && field.value(QStringLiteral("startBit")).toInteger() == 64
                    && field.value(QStringLiteral("width")).toInteger() == 32) {
                    field.insert(QStringLiteral("lengthInterpretation"),
                        QStringLiteral("frame_bytes"));
                    fields.replace(index, field);
                    markedLength = true;
                }
            }
            if (markedLength) {
                packetTemplate.insert(QStringLiteral("fields"), fields);
                templates.replace(0, packetTemplate);
                headerModel.insert(QStringLiteral("templates"), templates);
            }
        }
    }
    QJsonObject telemetryModel = TelemetryProtocolModel::withPacketMatches(
        headerModel, templatePacketValues, resolvedProtocolId);
    QJsonArray routedPackets;
    QVector<QString> packetIds;
    const QJsonArray matchedPackets = telemetryModel.value(QStringLiteral("packets")).toArray();
    const QJsonArray routedTemplates = telemetryModel.value(QStringLiteral("templates")).toArray();
    const qint64 headerPayloadStartByte = routedTemplates.isEmpty() ? 0
        : routedTemplates.first().toObject().value(QStringLiteral("payload")).toObject()
            .value(QStringLiteral("offsetBit")).toInteger() / 8;
    packetIds.resize(packets.size());
    for (int packetIndex = 0; packetIndex < packets.size(); ++packetIndex) {
        if (unboundLayout) continue;
        if (packetIndex >= matchedPackets.size() || packetIndex >= routePackets.size()
            || packetIndex >= packetRouteAccepted.size()) {
            issues.append(issue(QStringLiteral("error"),
                                QStringLiteral("SATELLITE_PACKET_BINDING_MISSING"),
                                packetIndex, -1, QStringLiteral("TmPkt"),
                                QStringLiteral("遥测包未生成对应的正式 packet 路由。")));
            continue;
        }
        QJsonObject packet = matchedPackets.at(packetIndex).toObject();
        if (!packetRouteAccepted.at(packetIndex)) {
            routedPackets.append(packet);
            continue;
        }
        if (!routePackets.at(packetIndex).toObject().isEmpty())
            packet.insert(QStringLiteral("route"), routePackets.at(packetIndex));
        // Keep the byte extent of all source fields with the packet itself.
        // Unsupported conversions may later be omitted from the formal
        // telemetry list, but that must not shorten the packet's known layout.
        const int lastPayloadByte = satelliteLastPosition(packets.at(packetIndex));
        const qint64 minimumFrameBytes = headerPayloadStartByte + lastPayloadByte + 1;
        if (minimumFrameBytes > 0
            && minimumFrameBytes <= std::numeric_limits<int>::max())
            packet.insert(QStringLiteral("minimumFrameBytes"), minimumFrameBytes);
        packet.insert(QStringLiteral("id"),
            TelemetryProtocolModel::stablePacketDefinitionId(packet, resolvedProtocolId));
        packetIds[packetIndex] = packet.value(QStringLiteral("id")).toString();
        routedPackets.append(packet);
    }
    telemetryModel.insert(QStringLiteral("packets"), routedPackets);
    if (unboundLayout) telemetryModel = {};
    for (int definitionIndex = 0; definitionIndex < definitions.size(); ++definitionIndex) {
        QJsonObject definition = definitions.at(definitionIndex).toObject();
        const int packetIndex = definition.value(QStringLiteral("sourceTableIndex")).toInt(-1);
        if (packetIndex < 0 || packetIndex >= packetIds.size()
            || packetIds.at(packetIndex).isEmpty()) continue;
        definition.insert(QStringLiteral("packetBindings"), QJsonArray{QJsonObject{
            {QStringLiteral("packetId"), packetIds.at(packetIndex)},
            {QStringLiteral("sourceId"), QString{}}}});
        definitions.replace(definitionIndex, definition);
    }
    const int skippedCount = skippedConversionCount(definitions);
    int errorCount = 0;
    int warningCount = 0;
    for (const QJsonValue& value : issues) {
        if (value.toObject().value(QStringLiteral("severity")).toString()
                == QStringLiteral("error")) ++errorCount;
        else if (value.toObject().value(QStringLiteral("severity")).toString()
                     == QStringLiteral("warning")) ++warningCount;
    }
    const QJsonObject protocol{
        {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
        {QStringLiteral("protocolId"), resolvedProtocolId},
        {QStringLiteral("protocolName"), protocolName},
        {QStringLiteral("protocolVersion"), revisionVersion},
        {QStringLiteral("createdAt"), revisionDate},
        {QStringLiteral("sourceFormat"), QStringLiteral("SatelliteXml")},
        {QStringLiteral("sourceDocument"), sourceInfo.fileName()},
        {QStringLiteral("packetOrder"), packetOrder},
        {QStringLiteral("telemetryModel"), telemetryModel},
        {QStringLiteral("telemetry"), definitions}};
    *draft = {
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("draft_id"), QStringLiteral("protocol-satellite-import-%1")
            .arg(QString::fromLatin1(digest.left(16)))},
        {QStringLiteral("status"), QStringLiteral("Draft")},
        {QStringLiteral("confirmed"), false},
        {QStringLiteral("created_at"), now},
        {QStringLiteral("source_document"), sourceInfo.absoluteFilePath()},
        {QStringLiteral("source_sha256"), QString::fromLatin1(digest)},
        {QStringLiteral("protocol"), protocol},
        {QStringLiteral("tables"), tables},
        {QStringLiteral("issues"), issues},
        {QStringLiteral("statistics"), QJsonObject{
            {QStringLiteral("source_format"), QStringLiteral("SatelliteXml")},
            {QStringLiteral("recognized_table_count"), tables.size()},
            {QStringLiteral("packet_count"), packets.size()},
            {QStringLiteral("telemetry_count"), definitions.size()},
            {QStringLiteral("imported_count"), definitions.size() - skippedCount},
            {QStringLiteral("skipped_count"), skippedCount},
            {QStringLiteral("empty_record_count"), emptyRecordCount},
            {QStringLiteral("subsystem_count"), [&]() {
                QSet<QString> subsystems;
                for (const SatellitePacket& packet : packets) subsystems.insert(packet.subsystem);
                return subsystems.size();
            }()},
            {QStringLiteral("scalar_count"), definitions.size()},
            {QStringLiteral("array_count"), 0},
            {QStringLiteral("bitfield_count"), typeCounts.value(QStringLiteral("BitField"))},
            {QStringLiteral("enum_count"), typeCounts.value(QStringLiteral("Enum"))},
            {QStringLiteral("error_count"), errorCount},
            {QStringLiteral("warning_count"), warningCount}}}};
    if (error) error->clear();
    return true;
}

QStringList LegacyConversion::coefficientArguments(const QString& source)
{
    QStringList arguments;
    qsizetype start = 0;
    int depth = 0;
    for (qsizetype index = 0; index < source.size(); ++index) {
        const QChar c = source.at(index);
        if (c == QLatin1Char('(')) ++depth;
        else if (c == QLatin1Char(')')) --depth;
        else if (!depth && QStringLiteral(",，;；").contains(c)) {
            arguments.append(source.mid(start, index - start).trimmed());
            start = index + 1;
        }
    }
    arguments.append(source.mid(start).trimmed());
    return arguments;
}

bool LegacyConversion::apply(QJsonObject* definition, QString* issue)
{
    if (issue) issue->clear();
    const auto reject = [issue](const QString& message) {
        if (issue) *issue = message;
        return false;
    };
    if (!definition) return reject(QStringLiteral("缺少遥测定义。"));
    const QString original = definition->value(QStringLiteral("sourceFunction")).toString().trimmed();
    const QString coefficient = definition->value(QStringLiteral("sourceCoefficient")).toString().trimmed();
    if (original.isEmpty() || original == QStringLiteral("/")) {
        if (coefficient.isEmpty() || coefficient == QStringLiteral("/")) return true;
        return reject(QStringLiteral("填写了公式系数，但没有公式编号。"));
    }

    const QString function = canonicalFunction(original);
    if (!isImplementedLegacyFunction(function)) {
        static const QRegularExpression numbered(QStringLiteral("^Func[0-9]+$"),
                                                  QRegularExpression::CaseInsensitiveOption);
        if (!numbered.match(original).hasMatch())
            return reject(QStringLiteral("未识别旧版换算函数 %1").arg(original));
        definition->insert(QStringLiteral("enabled"), false);
        definition->insert(QStringLiteral("availability"), QStringLiteral("conversion_unresolved"));
        if (issue) *issue = QStringLiteral("%1（无法解析），已保留原始公式和系数，未启用此遥测。").arg(original);
        return true;
    }

    auto conversion = definition->value(QStringLiteral("conversion")).toObject();
    if (function == QStringLiteral("FuncIfelse")) {
        // A satellite XML formula may already have been compiled from its
        // three separate operands. A placeholder alone is not executable.
        const auto formula = conversion.value(QStringLiteral("formula")).toObject();
        if (formula.value(QStringLiteral("expression")).toString().trimmed().isEmpty())
            return reject(QStringLiteral("FuncIfelse 缺少可执行条件表达式。"));
        return true;
    }
    const auto compiled = linearConversion(function, coefficient);
    if (!compiled.warning.isEmpty()) return reject(compiled.warning);
    const auto formula = legacyFormula(function, compiled, definition->value(QStringLiteral("id")).toString());
    if (function == QStringLiteral("FuncExpr") && (formula.isEmpty() || coefficient == QStringLiteral("/")
        || coefficient.contains(QStringLiteral("功能未实现"))))
        return reject(QStringLiteral("FuncExpr 缺少表达式。"));

    QString signId;
    if (function == QStringLiteral("Func0017")) {
        signId = coefficientArguments(coefficient).value(0).trimmed();
        if (signId.isEmpty()) return reject(QStringLiteral("Func0017 缺少符号遥测代号。"));
    }
    conversion.remove(QStringLiteral("scale"));
    conversion.remove(QStringLiteral("bias"));
    conversion.remove(QStringLiteral("formula"));
    if (!formula.isEmpty()) conversion.insert(QStringLiteral("formula"), formula);
    if (compiled.scale && *compiled.scale != 1.0) conversion.insert(QStringLiteral("scale"), *compiled.scale);
    if (compiled.bias != 0.0) conversion.insert(QStringLiteral("bias"), compiled.bias);
    if (conversion.isEmpty()) definition->remove(QStringLiteral("conversion"));
    else definition->insert(QStringLiteral("conversion"), conversion);
    if (!signId.isEmpty()) definition->insert(QStringLiteral("signTelemetryId"), signId);
    return true;
}
