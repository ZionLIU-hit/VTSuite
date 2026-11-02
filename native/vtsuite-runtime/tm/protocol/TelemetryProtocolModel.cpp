#include "TelemetryProtocolModel.h"
#include "ProtocolDatagramFraming.h"
#include "PacketIdentifierValue.h"
#include "ProtocolCondition.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QCryptographicHash>
#include <QSet>
#include <QRegularExpression>
#include <QVector>
#include <algorithm>
#include <limits>

namespace {

bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

QString fieldIdForIndex(int index) { return QStringLiteral("header_%1").arg(index + 1); }

QJsonValue parsedInteger(QString text)
{
    text = text.trimmed();
    bool ok = false;
    qulonglong value = text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)
        ? text.mid(2).toULongLong(&ok, 16) : text.toULongLong(&ok, 10);
    return ok && value <= static_cast<qulonglong>(std::numeric_limits<qint64>::max())
        ? QJsonValue(static_cast<qint64>(value)) : QJsonValue(text);
}

bool integer(const QJsonObject& object, const QString& key, qint64* value)
{
    const QJsonValue item = object.value(key);
    if (!item.isDouble()) return false;
    *value = item.toInteger();
    return true;
}

bool parseGroupIdHex(const QString& text, QByteArray* groupId)
{
    if (!groupId) return false;
    QString compact = text;
    compact.remove(QRegularExpression(QStringLiteral("\\s+")));
    if (compact.isEmpty() || compact.size() % 2 != 0
        || !QRegularExpression(QStringLiteral("^[0-9A-Fa-f]+$")).match(compact).hasMatch())
        return false;
    *groupId = QByteArray::fromHex(compact.toLatin1());
    return !groupId->isEmpty();
}

QString groupIdHex(const QByteArray& groupId)
{
    const QByteArray hex = groupId.toHex().toUpper();
    QString result;
    for (qsizetype index = 0; index < hex.size(); index += 2) {
        if (!result.isEmpty()) result.append(QLatin1Char(' '));
        result.append(QString::fromLatin1(hex.mid(index, 2)));
    }
    return result;
}

QJsonValue normalizedIdentityValue(const QJsonValue& value)
{
    return value.isString() ? parsedInteger(value.toString()) : value;
}

QJsonArray normalizedMatches(const QJsonValue& value)
{
    QVector<QJsonObject> matches;
    for (const QJsonValue& item : value.toArray()) {
        const QJsonObject source = item.toObject();
        QJsonObject match;
        const QString fieldId = source.value(QStringLiteral("fieldId")).toString().trimmed();
        if (!fieldId.isEmpty()) match.insert(QStringLiteral("fieldId"), fieldId);
        if (source.contains(QStringLiteral("value")))
            match.insert(QStringLiteral("value"),
                         normalizedIdentityValue(source.value(QStringLiteral("value"))));
        matches.append(match);
    }
    std::sort(matches.begin(), matches.end(), [](const QJsonObject& left,
                                                  const QJsonObject& right) {
        const QString leftField = left.value(QStringLiteral("fieldId")).toString();
        const QString rightField = right.value(QStringLiteral("fieldId")).toString();
        if (leftField != rightField) return leftField < rightField;
        return QJsonDocument(left).toJson(QJsonDocument::Compact)
            < QJsonDocument(right).toJson(QJsonDocument::Compact);
    });
    QJsonArray result;
    for (const QJsonObject& match : matches) result.append(match);
    return result;
}

QJsonObject normalizedCondition(const QJsonValue& value)
{
    QJsonObject normalized;
    const QJsonObject source = value.toObject();
    return ProtocolCondition::normalize(source, &normalized) ? normalized : source;
}

QString stablePacketDefinitionIdImpl(const QJsonObject& packet,
                                     const QString& protocolIdentity)
{
    QStringList sourceIds;
    for (const QJsonValue& value : packet.value(
             QStringLiteral("protocolSetSourceIds")).toArray()) {
        const QString sourceId = value.toString().trimmed();
        if (!sourceId.isEmpty() && !sourceIds.contains(sourceId)) sourceIds.append(sourceId);
    }
    sourceIds.sort();
    QString scopedProtocolIdentity = protocolIdentity.trimmed();
    if (!sourceIds.isEmpty())
        scopedProtocolIdentity += QChar(0x1f) + sourceIds.join(QChar(0x1f));
    QJsonObject semantic{
        {QStringLiteral("protocolIdentity"), scopedProtocolIdentity},
        {QStringLiteral("name"), packet.value(QStringLiteral("name")).toString().trimmed()},
        {QStringLiteral("templateId"), packet.value(QStringLiteral("templateId")).toString().trimmed()},
        {QStringLiteral("match"), normalizedMatches(packet.value(QStringLiteral("match")))}};
    if (packet.value(QStringLiteral("minimumFrameBytes")).isDouble())
        semantic.insert(QStringLiteral("minimumFrameBytes"),
                        packet.value(QStringLiteral("minimumFrameBytes")).toInteger());
    const QString byteOrder = packet.value(QStringLiteral("byte_order")).toString();
    if (byteOrder == QStringLiteral("big") || byteOrder == QStringLiteral("little"))
        semantic.insert(QStringLiteral("byte_order"), byteOrder);
    const QJsonObject condition = normalizedCondition(packet.value(QStringLiteral("condition")));
    if (!condition.isEmpty()) semantic.insert(QStringLiteral("condition"), condition);
    const QJsonObject route = packet.value(QStringLiteral("route")).toObject();
    if (!route.isEmpty()) {
        QJsonObject normalizedRoute{
            {QStringLiteral("kind"), route.value(QStringLiteral("kind"))},
            {QStringLiteral("selectorKind"), route.value(QStringLiteral("selectorKind"))}};
        QByteArray groupId;
        if (parseGroupIdHex(route.value(QStringLiteral("groupIdHex")).toString(), &groupId))
            normalizedRoute.insert(QStringLiteral("groupIdHex"), groupIdHex(groupId));
        if (route.value(QStringLiteral("selectorValue")).isDouble())
            normalizedRoute.insert(QStringLiteral("selectorValue"),
                                   route.value(QStringLiteral("selectorValue")).toInteger());
        if (route.value(QStringLiteral("dataLength")).isDouble())
            normalizedRoute.insert(QStringLiteral("dataLength"),
                                   route.value(QStringLiteral("dataLength")).toInteger());
        if (route.value(QStringLiteral("payloadStartByte")).isDouble())
            normalizedRoute.insert(QStringLiteral("payloadStartByte"),
                                   route.value(QStringLiteral("payloadStartByte")).toInteger());
        semantic.insert(QStringLiteral("route"), normalizedRoute);
    }
    return QStringLiteral("packet_%1").arg(QString::fromLatin1(
        QCryptographicHash::hash(QJsonDocument(semantic).toJson(QJsonDocument::Compact),
                                QCryptographicHash::Sha256).toHex().left(16)));
}

bool parsePacketRoute(const QJsonObject& model, const QJsonObject& packet,
                     TelemetryPacketRoute* result, QString* error)
{
    if (!result) return fail(error, QStringLiteral("PacketDefinition 输出参数为空。"));
    TelemetryPacketRoute route;
    route.id = packet.value(QStringLiteral("id")).toString().trimmed();
    route.name = packet.value(QStringLiteral("name")).toString().trimmed();
    route.templateId = packet.value(QStringLiteral("templateId")).toString().trimmed();
    route.match = packet.value(QStringLiteral("match")).toArray();
    route.condition = packet.value(QStringLiteral("condition")).toObject();
    const QString byteOrder = packet.value(QStringLiteral("byte_order"))
        .toString(QStringLiteral("inherit"));
    route.byteOrder = byteOrder == QStringLiteral("big")
        ? TelemetryPacketByteOrder::BigEndian : byteOrder == QStringLiteral("little")
            ? TelemetryPacketByteOrder::LittleEndian : TelemetryPacketByteOrder::Inherit;

    QSet<QString> sourceIds;
    for (const QJsonValue& source : packet.value(
             QStringLiteral("protocolSetSourceIds")).toArray()) {
        const QString sourceId = source.toString().trimmed();
        if (sourceId.isEmpty() || sourceIds.contains(sourceId))
            return fail(error, QStringLiteral("报文 %1 的 protocolSetSourceIds 为空或重复。")
                               .arg(route.id));
        sourceIds.insert(sourceId);
        route.sourceIds.append(sourceId);
    }

    if (packet.contains(QStringLiteral("route"))
        && !packet.value(QStringLiteral("route")).isObject())
        return fail(error, QStringLiteral("报文 %1 的 route 必须是对象。" ).arg(route.id));
    const QJsonObject serializedRoute = packet.value(QStringLiteral("route")).toObject();
    if (packet.contains(QStringLiteral("route")) && serializedRoute.isEmpty())
        return fail(error, QStringLiteral("报文 %1 的 route 不能为空对象。" ).arg(route.id));
    if (!serializedRoute.isEmpty()) {
        for (auto it = serializedRoute.begin(); it != serializedRoute.end(); ++it) {
            if (!QSet<QString>{QStringLiteral("kind"), QStringLiteral("groupIdHex"),
                    QStringLiteral("selectorKind"), QStringLiteral("selectorValue"),
                    QStringLiteral("dataLength"), QStringLiteral("payloadStartByte")}
                    .contains(it.key()))
                return fail(error, QStringLiteral("报文 %1 的 route 含未知字段“%2”。")
                                   .arg(route.id, it.key()));
        }
        const QString kind = serializedRoute.value(QStringLiteral("kind")).toString();
        if (kind == QStringLiteral("group_frame"))
            route.kind = TelemetryPacketRouteKind::GroupFrame;
        else if (kind == QStringLiteral("satellite_packet"))
            route.kind = TelemetryPacketRouteKind::SatellitePacket;
        else
            return fail(error, QStringLiteral("报文 %1 的 route.kind 无效。").arg(route.id));

        if (!parseGroupIdHex(serializedRoute.value(QStringLiteral("groupIdHex")).toString(),
                             &route.groupId))
            return fail(error, QStringLiteral("报文 %1 的 route.groupIdHex 无效。").arg(route.id));
        if (route.groupId.size() != 2)
            return fail(error, QStringLiteral("报文 %1 的 route.groupIdHex 必须包含两个字节。")
                               .arg(route.id));
        const QString selectorKind = serializedRoute.value(
            QStringLiteral("selectorKind")).toString();
        const QString expectedSelector = route.kind == TelemetryPacketRouteKind::GroupFrame
            ? QStringLiteral("frame_id_hex") : QStringLiteral("satellite_packet_index");
        if (selectorKind != expectedSelector)
            return fail(error, QStringLiteral("报文 %1 的 route.selectorKind 与 route.kind 不匹配。")
                               .arg(route.id));
        route.selectorKind = route.kind == TelemetryPacketRouteKind::GroupFrame
            ? TelemetryPacketSelectorKind::FrameIdentifierHex
            : TelemetryPacketSelectorKind::SatellitePacketIndex;
        qint64 selectorValue = -1;
        qint64 dataLength = 0;
        if (!integer(serializedRoute, QStringLiteral("selectorValue"), &selectorValue)
            || selectorValue < 0 || selectorValue > 255
            || !integer(serializedRoute, QStringLiteral("dataLength"), &dataLength)
            || dataLength <= 0 || dataLength > std::numeric_limits<int>::max())
            return fail(error, QStringLiteral("报文 %1 的 route selectorValue/dataLength 无效。")
                               .arg(route.id));
        route.selectorValue = static_cast<int>(selectorValue);
        route.dataLength = static_cast<int>(dataLength);
        if (serializedRoute.contains(QStringLiteral("payloadStartByte"))) {
            qint64 payloadStartByte = -1;
            if (!integer(serializedRoute, QStringLiteral("payloadStartByte"), &payloadStartByte)
                || payloadStartByte < 0
                || payloadStartByte > std::numeric_limits<int>::max())
                return fail(error, QStringLiteral("报文 %1 的 route.payloadStartByte 无效。")
                                   .arg(route.id));
            route.payloadStartByte = static_cast<int>(payloadStartByte);
        }
    }

    if (!route.templateId.isEmpty()) {
        for (const QJsonValue& value : model.value(QStringLiteral("templates")).toArray()) {
            const QJsonObject packetTemplate = value.toObject();
            if (packetTemplate.value(QStringLiteral("id")).toString() != route.templateId) continue;
            const QJsonObject payload = packetTemplate.value(QStringLiteral("payload")).toObject();
            if (payload.contains(QStringLiteral("offsetBit"))) {
                const qint64 offsetBit = payload.value(QStringLiteral("offsetBit")).toInteger(-1);
                if (offsetBit < 0 || offsetBit % 8 != 0)
                    return fail(error, QStringLiteral("模板 %1 的 payload.offsetBit 必须按字节对齐。")
                                       .arg(route.templateId));
                if (route.payloadStartByte >= 0)
                    return fail(error, QStringLiteral(
                        "报文 %1 不得同时保存模板 payload.offsetBit 与 route.payloadStartByte。")
                        .arg(route.id));
                route.payloadStartByte = static_cast<int>(offsetBit / 8);
                route.templatePayloadOffsetPresent = true;
            }
            break;
        }
    }
    if (route.kind != TelemetryPacketRouteKind::HeaderMatch
        && route.payloadStartByte >= route.dataLength)
        return fail(error, QStringLiteral("报文 %1 的 payload 起点不得超过数据长度。")
                           .arg(route.id));

    *result = std::move(route);
    if (error) error->clear();
    return true;
}

bool packetBindingsReferToRoutes(const QVector<TelemetryDefinition>& definitions,
                                 const QHash<QString, std::shared_ptr<const TelemetryPacketRoute>>& routes,
                                 QString* error)
{
    for (const TelemetryDefinition& definition : definitions) {
        QSet<QString> seen;
        for (const TelemetryPacketBinding& binding : definition.packetBindings) {
            const QString packetId = binding.packetId.trimmed();
            if (packetId.isEmpty())
                return fail(error, QStringLiteral("遥测 %1 的 packetBindings.packetId 为空。")
                                   .arg(definition.id));
            const QString identity = packetId + QChar(0x1f) + binding.sourceId;
            if (seen.contains(identity))
                return fail(error, QStringLiteral("遥测 %1 的 packetBinding 重复。")
                                   .arg(definition.id));
            seen.insert(identity);
            const auto found = routes.constFind(packetId);
            if (found == routes.cend())
                return fail(error, QStringLiteral("遥测 %1 引用了不存在的 packetId %2。")
                                   .arg(definition.id, packetId));
            const QString sourceId = binding.sourceId.trimmed();
            const QStringList& owners = found.value()->sourceIds;
            if (owners.isEmpty()) {
                if (!sourceId.isEmpty())
                    return fail(error, QStringLiteral(
                        "遥测 %1 对非 Protocol Set packet %2 指定了 sourceId。")
                        .arg(definition.id, packetId));
            } else if (sourceId.isEmpty() || !owners.contains(sourceId)) {
                return fail(error, QStringLiteral(
                    "遥测 %1 的 packetBinding sourceId 与 packet %2 所属来源不匹配。")
                    .arg(definition.id, packetId));
            }
        }
    }
    if (error) error->clear();
    return true;
}

} // namespace

QString TelemetryProtocolModel::stablePacketDefinitionId(
    const QJsonObject& packet, const QString& protocolIdentity)
{
    return stablePacketDefinitionIdImpl(packet, protocolIdentity);
}

QJsonObject TelemetryProtocolModel::packetRouteToJson(const TelemetryPacketRoute& packet)
{
    if (packet.kind == TelemetryPacketRouteKind::HeaderMatch) return {};
    const QString kind = packet.kind == TelemetryPacketRouteKind::GroupFrame
        ? QStringLiteral("group_frame") : QStringLiteral("satellite_packet");
    const QString selectorKind = packet.selectorKind
            == TelemetryPacketSelectorKind::FrameIdentifierHex
        ? QStringLiteral("frame_id_hex") : QStringLiteral("satellite_packet_index");
    QJsonObject result{
        {QStringLiteral("kind"), kind},
        {QStringLiteral("groupIdHex"), groupIdHex(packet.groupId)},
        {QStringLiteral("selectorKind"), selectorKind},
        {QStringLiteral("selectorValue"), packet.selectorValue},
        {QStringLiteral("dataLength"), packet.dataLength}};
    if (packet.payloadStartByte >= 0 && !packet.templatePayloadOffsetPresent)
        result.insert(QStringLiteral("payloadStartByte"), packet.payloadStartByte);
    return result;
}

bool TelemetryProtocolModel::resolvePacket(const QJsonObject& model,
                                            const QString& packetId,
                                            TelemetryPacketRoute* packet,
                                            QString* error)
{
    for (const QJsonValue& value : model.value(QStringLiteral("packets")).toArray()) {
        const QJsonObject serialized = value.toObject();
        if (serialized.value(QStringLiteral("id")).toString() != packetId) continue;
        return parsePacketRoute(model, serialized, packet, error);
    }
    return fail(error, QStringLiteral("找不到 PacketDefinition %1。 ").arg(packetId));
}

bool TelemetryProtocolModel::validatePacketBindings(
    const QVector<TelemetryDefinition>& definitions, const QJsonObject& model,
    QString* error)
{
    QHash<QString, std::shared_ptr<const TelemetryPacketRoute>> routes;
    for (const QJsonValue& value : model.value(QStringLiteral("packets")).toArray()) {
        TelemetryPacketRoute route;
        if (!parsePacketRoute(model, value.toObject(), &route, error)) return false;
        const QString id = route.id;
        if (id.isEmpty() || routes.contains(id))
            return fail(error, QStringLiteral("PacketDefinition ID 为空或重复。"));
        routes.insert(id, std::make_shared<const TelemetryPacketRoute>(std::move(route)));
    }
    return packetBindingsReferToRoutes(definitions, routes, error);
}

bool TelemetryProtocolModel::resolvePacketBindings(
    QVector<TelemetryDefinition>* definitions, const QJsonObject& model,
    QString* error)
{
    if (!definitions) return fail(error, QStringLiteral("遥测定义输出参数为空。"));
    QHash<QString, std::shared_ptr<const TelemetryPacketRoute>> routes;
    for (const QJsonValue& value : model.value(QStringLiteral("packets")).toArray()) {
        TelemetryPacketRoute route;
        if (!parsePacketRoute(model, value.toObject(), &route, error)) return false;
        const QString id = route.id;
        if (id.isEmpty() || routes.contains(id))
            return fail(error, QStringLiteral("PacketDefinition ID 为空或重复。"));
        routes.insert(id, std::make_shared<const TelemetryPacketRoute>(std::move(route)));
    }
    if (!packetBindingsReferToRoutes(*definitions, routes, error)) return false;
    for (TelemetryDefinition& definition : *definitions) {
        for (TelemetryPacketBinding& binding : definition.packetBindings)
            binding.resolvedPacket = routes.value(binding.packetId.trimmed());
    }
    if (error) error->clear();
    return true;
}

QString TelemetryProtocolModel::canonicalRole(const QString& role, const QString& fieldName)
{
    const QString text = (role + QLatin1Char(' ') + fieldName).trimmed().toLower();
    if (text.contains(QStringLiteral("包长度")) || text.contains(QStringLiteral("包长"))
        || text.contains(QStringLiteral("packet_length"))) return QStringLiteral("packet_length");
    if (text.contains(QStringLiteral("识别")) || text.contains(QStringLiteral("标识"))
        || text.contains(QStringLiteral("packet_identifier"))) return QStringLiteral("packet_identifier");
    if (text.contains(QStringLiteral("序列")) || text.contains(QStringLiteral("sequence")))
        return QStringLiteral("sequence_counter");
    if (text.contains(QStringLiteral("时间")) || text.contains(QStringLiteral("timestamp")))
        return QStringLiteral("timestamp");
    if (text.contains(QStringLiteral("校验")) || text.contains(QStringLiteral("checksum")))
        return QStringLiteral("checksum");
    if (text.contains(QStringLiteral("保留")) || text.contains(QStringLiteral("reserved")))
        return QStringLiteral("reserved");
    if (text.contains(QStringLiteral("固定")) || text.contains(QStringLiteral("magic")))
        return QStringLiteral("magic");
    return QStringLiteral("normal");
}

bool TelemetryProtocolModel::validate(const QJsonObject& protocol, QString* error)
{
    const QJsonObject model = protocol.value(QStringLiteral("telemetryModel")).toObject();
    if (model.isEmpty()) {
        if (error) error->clear();
        return true;
    }
    const auto framing = model.value(QStringLiteral("datagramFraming"));
    if (!framing.isUndefined()) {
        if (!framing.isObject()) return fail(error, QStringLiteral("datagramFraming 必须为对象。"));
        for (const auto& key : {QStringLiteral("lengthPrefix16"), QStringLiteral("markerLength32"), QStringLiteral("concatenatedPackets")}) {
            const auto enabled=framing.toObject().value(key);
            if (!enabled.isUndefined() && !enabled.isBool())
                return fail(error, QStringLiteral("datagramFraming.%1 必须为布尔值。").arg(key));
        }
    }
    const auto padding=framing.toObject().value(QStringLiteral("trailingZeroPaddingBytes"));
    if(!padding.isUndefined() && (!padding.isDouble() || (padding.toDouble()!=0 && padding.toDouble()!=2)))
        return fail(error,QStringLiteral("trailingZeroPaddingBytes 必须为 0 或 2。"));
    if (model.value(QStringLiteral("schemaVersion")).toString() != QStringLiteral("1.0"))
        return fail(error, QStringLiteral("telemetryModel.schemaVersion 必须为 1.0。"));
    if (model.value(QStringLiteral("status")).toString() == QStringLiteral("pending_template"))
        return fail(error, QStringLiteral("报文模板待配置，当前协议不可实时解码。"));
    const QString offsetBase = model.value(QStringLiteral("offsetBase"))
        .toString(QStringLiteral("packet_start"));
    if (offsetBase != QStringLiteral("packet_start")
        && offsetBase != QStringLiteral("payload_start"))
        return fail(error, QStringLiteral("telemetryModel.offsetBase 必须为 packet_start 或 payload_start。"));
    const QJsonArray templates = model.value(QStringLiteral("templates")).toArray();
    const QJsonArray packets = model.value(QStringLiteral("packets")).toArray();
    if (templates.isEmpty() && packets.isEmpty())
        return fail(error, QStringLiteral("telemetryModel 需要报文模板或包设置。"));
    QSet<QString> templateIds;
    for (int templateIndex = 0; templateIndex < templates.size(); ++templateIndex) {
        const QJsonObject item = templates.at(templateIndex).toObject();
        const QString id = item.value(QStringLiteral("id")).toString().trimmed();
        if (id.isEmpty() || templateIds.contains(id))
            return fail(error, QStringLiteral("telemetryModel 模板 ID 重复或为空。"));
        templateIds.insert(id);
        const QJsonArray fields = item.value(QStringLiteral("fields")).toArray();
        if (fields.isEmpty() && id != QStringLiteral("raw_stream"))
            return fail(error, QStringLiteral("模板 %1 缺少 fields。" ).arg(id));
        QSet<QString> fieldIds;
        qint64 maxEnd = 0;
        for (const QJsonValue& value : fields) {
            const QJsonObject field = value.toObject();
            const QString fieldId = field.value(QStringLiteral("id")).toString().trimmed();
            qint64 start = 0;
            qint64 width = 0;
            if (fieldId.isEmpty() || fieldIds.contains(fieldId)
                || !integer(field, QStringLiteral("startBit"), &start)
                || !integer(field, QStringLiteral("width"), &width)
                || start < 0 || width <= 0) {
                return fail(error, QStringLiteral("模板 %1 的字段位置/宽度无效。" ).arg(id));
            }
            fieldIds.insert(fieldId);
            const QString role = field.value(QStringLiteral("role")).toString(
                QStringLiteral("normal"));
            if (!QSet<QString>{QStringLiteral("normal"), QStringLiteral("magic"),
                    QStringLiteral("packet_identifier"), QStringLiteral("packet_length"),
                    QStringLiteral("sequence_counter"), QStringLiteral("timestamp"),
                    QStringLiteral("checksum"), QStringLiteral("reserved")}.contains(role))
                return fail(error, QStringLiteral("模板 %1 的字段 role 无效：%2").arg(id, role));
            if (field.contains(QStringLiteral("lengthInterpretation"))) {
                const auto interpretation=field.value(QStringLiteral("lengthInterpretation")).toString();
                if (role != QStringLiteral("packet_length") || !QSet<QString>{
                    QStringLiteral("frame_bytes"), QStringLiteral("data_bytes_minus_one"),
                    QStringLiteral("pending_real_packet_validation")}.contains(interpretation))
                    return fail(error, QStringLiteral("模板 %1 的包长解释无效。").arg(id));
                if (start % 8 || width % 8 || width > 32)
                    return fail(error, QStringLiteral("模板 %1 的包长字段必须按字节对齐且不超过 32 bit。").arg(id));
            }
            maxEnd = qMax(maxEnd, start + width);
        }
        const QJsonObject payload = item.value(QStringLiteral("payload")).toObject();
        if (payload.contains(QStringLiteral("offsetBit"))) {
            qint64 payloadOffset = 0;
            if (!integer(payload, QStringLiteral("offsetBit"), &payloadOffset)
                || payloadOffset < maxEnd)
                return fail(error, QStringLiteral("模板 %1 的 payload.offsetBit 不能早于包头结束位。" ).arg(id));
        }
    }
    QSet<QString> packetIds;
    for (const QJsonValue& value : packets) {
        const QJsonObject packet = value.toObject();
        const QString id = packet.value(QStringLiteral("id")).toString().trimmed();
        const QString templateId = packet.value(QStringLiteral("templateId")).toString().trimmed();
        if (id.isEmpty() || packetIds.contains(id)
            || (!templateId.isEmpty() && !templateIds.contains(templateId)))
            return fail(error, QStringLiteral("telemetryModel 报文 ID 或 templateId 无效。"));
        if (packet.contains(QStringLiteral("byte_order"))) {
            const QJsonValue byteOrderValue = packet.value(QStringLiteral("byte_order"));
            if (!byteOrderValue.isString()
                || !QSet<QString>{QStringLiteral("inherit"), QStringLiteral("big"),
                                  QStringLiteral("little")}.contains(byteOrderValue.toString()))
                return fail(error, QStringLiteral(
                    "telemetryModel 报文 byte_order 必须为 inherit、big 或 little。"));
        }
        if (packet.contains(QStringLiteral("minimumFrameBytes"))) {
            qint64 minimumFrameBytes = 0;
            if (!integer(packet, QStringLiteral("minimumFrameBytes"), &minimumFrameBytes)
                || minimumFrameBytes <= 0
                || minimumFrameBytes > std::numeric_limits<int>::max())
                return fail(error, QStringLiteral(
                    "telemetryModel 报文 minimumFrameBytes 必须为正整数且可由解码器表示。"));
        }
        packetIds.insert(id);
        if (packet.contains(QStringLiteral("condition"))) {
            const QJsonValue conditionValue = packet.value(QStringLiteral("condition"));
            if (!conditionValue.isObject())
                return fail(error, QStringLiteral("telemetryModel 报文 condition 必须是对象。"));
            QJsonObject normalized;
            QString conditionError;
            if (!ProtocolCondition::normalize(conditionValue.toObject(), &normalized,
                                              &conditionError))
                return fail(error, QStringLiteral("telemetryModel 报文 condition 无效：%1")
                                      .arg(conditionError));
        }
        TelemetryPacketRoute resolvedRoute;
        if (!parsePacketRoute(model, packet, &resolvedRoute, error)) return false;
        if (templateId.isEmpty()) {
            if (!packet.value(QStringLiteral("match")).toArray().isEmpty())
                return fail(error, QStringLiteral("无模板报文不能设置模板字段匹配条件。"));
            continue;
        }
        const QJsonObject packetTemplate = std::find_if(templates.cbegin(), templates.cend(),
            [&](const QJsonValue& candidate) { return candidate.toObject().value(
                QStringLiteral("id")).toString() == templateId; })->toObject();
        QSet<QString> packetFieldIds;
        for (const QJsonValue& field : packetTemplate.value(QStringLiteral("fields")).toArray())
            packetFieldIds.insert(field.toObject().value(QStringLiteral("id")).toString());
        for (const QJsonValue& matchValue : packet.value(QStringLiteral("match")).toArray()) {
            const QJsonObject match = matchValue.toObject();
            if (match.value(QStringLiteral("fieldId")).toString().trimmed().isEmpty()
                || !packetFieldIds.contains(match.value(QStringLiteral("fieldId")).toString())
                || !match.contains(QStringLiteral("value")))
                return fail(error, QStringLiteral("telemetryModel 报文匹配条件缺少 fieldId/value。"));
            for (const QJsonValue& fieldValue : packetTemplate.value(QStringLiteral("fields")).toArray()) {
                const QJsonObject field = fieldValue.toObject();
                if (field.value(QStringLiteral("id")) != match.value(QStringLiteral("fieldId"))) continue;
                QByteArray expected;
                if (!PacketIdentifierValue::parse(match.value(QStringLiteral("value")),
                        field.value(QStringLiteral("width")).toInteger(), &expected))
                    return fail(error, QStringLiteral("报文 %1 的字段 %2 匹配值无效或超出声明位宽。")
                        .arg(packet.value(QStringLiteral("name")).toString(),
                             field.value(QStringLiteral("name")).toString()));
            }
        }
    }
    if (error) error->clear();
    return true;
}

QJsonObject TelemetryProtocolModel::legacyHeaderModel(const QJsonArray& header,
                                                       const QJsonArray& packetOrder,
                                                       const QString& protocolIdentity)
{
    QJsonArray fields;
    for (const QJsonValue& value : header) {
        const QJsonObject source = value.toObject();
        const QString name = source.value(QStringLiteral("name")).toString().trimmed();
        bool widthOk = false;
        bool startOk = false;
        const qint64 width = source.value(QStringLiteral("bitLen")).isString()
            ? source.value(QStringLiteral("bitLen")).toString().toLongLong(&widthOk)
            : source.value(QStringLiteral("bitLen")).toInteger(0);
        const qint64 start = source.value(QStringLiteral("startBitLocation")).isString()
            ? source.value(QStringLiteral("startBitLocation")).toString().toLongLong(&startOk)
            : source.value(QStringLiteral("startBitLocation")).toInteger(0);
        if (!source.value(QStringLiteral("bitLen")).isString()) widthOk = true;
        if (!source.value(QStringLiteral("startBitLocation")).isString()) startOk = true;
        if (name.isEmpty() || !widthOk || !startOk || width <= 0 || start < 0) continue;
        fields.append(QJsonObject{
            {QStringLiteral("id"), fieldIdForIndex(fields.size())},
            {QStringLiteral("name"), name},
            {QStringLiteral("startBit"), start},
            {QStringLiteral("width"), width},
            {QStringLiteral("byteOrder"), QStringLiteral("BigEndian")},
            {QStringLiteral("bitNumbering"), QStringLiteral("MSB0")},
            {QStringLiteral("role"), canonicalRole(
                 source.value(QStringLiteral("role")).toString(), name)}});
    }
    if (fields.isEmpty() && packetOrder.size() > 1) {
        return QJsonObject{{QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
                           {QStringLiteral("status"), QStringLiteral("pending_template")},
                           {QStringLiteral("offsetBase"), QStringLiteral("payload_start")},
                           {QStringLiteral("templates"), QJsonArray{}},
                           {QStringLiteral("packets"), QJsonArray{}}};
    }
    const QString templateId = fields.isEmpty() ? QStringLiteral("raw_stream")
        : QStringLiteral("packet_template_%1").arg(QString::fromLatin1(
        QCryptographicHash::hash(QJsonDocument(fields).toJson(QJsonDocument::Compact),
                                QCryptographicHash::Sha256).toHex().left(12)));
    QJsonArray packets;
    for (const QJsonValue& value : packetOrder) {
        const QString name = value.toString().trimmed();
        if (name.isEmpty()) continue;
        QJsonObject packet{
            {QStringLiteral("name"), name},
            {QStringLiteral("templateId"), templateId},
            {QStringLiteral("match"), QJsonArray{}}};
        packet.insert(QStringLiteral("id"),
                      stablePacketDefinitionId(packet, protocolIdentity));
        packets.append(packet);
    }
    return ProtocolDatagramFraming::normalizedModel(QJsonObject{
        {QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
        {QStringLiteral("offsetBase"), QStringLiteral("payload_start")},
        {QStringLiteral("byteOrder"), QStringLiteral("BigEndian")},
        {QStringLiteral("bitNumbering"), QStringLiteral("MSB0")},
        {QStringLiteral("templates"), QJsonArray{QJsonObject{
            {QStringLiteral("id"), templateId},
            {QStringLiteral("name"), fields.isEmpty()
                ? QStringLiteral("原始数据流（无报文头）")
                : QStringLiteral("旧协议兼容模板")},
            {QStringLiteral("fields"), fields},
            {QStringLiteral("payload"), QJsonObject{
                {QStringLiteral("offsetMode"), QStringLiteral("auto")},
                {QStringLiteral("offsetBit"), [&fields] {
                    qint64 end = 0;
                    for (const QJsonValue& value : fields) {
                        const QJsonObject field = value.toObject();
                        end = qMax(end, field.value(QStringLiteral("startBit")).toInteger()
                                        + field.value(QStringLiteral("width")).toInteger());
                    }
                    return end;
                }()}}}}}},
        {QStringLiteral("packets"), packets}});
}

QJsonObject TelemetryProtocolModel::withPacketMatches(
    const QJsonObject& input, const QJsonArray& packetValues,
    const QString& protocolIdentity)
{
    QJsonObject model = input;
    const QJsonArray templates = model.value(QStringLiteral("templates")).toArray();
    if (templates.isEmpty()) return model;
    QHash<QString, QJsonObject> existingPacketsByName;
    for (const QJsonValue& value : model.value(QStringLiteral("packets")).toArray()) {
        const QJsonObject packet = value.toObject();
        const QString name = packet.value(QStringLiteral("name")).toString().trimmed();
        if (!name.isEmpty()) existingPacketsByName.insert(name, packet);
    }
    QJsonArray packets;
    for (const QJsonValue& packetValue : packetValues) {
        const QJsonObject source = packetValue.toObject();
        const QString name = source.value(QStringLiteral("name")).toString().trimmed();
        if (name.isEmpty()) continue;
        const QJsonObject existing = existingPacketsByName.value(name);
        const QString templateId = source.value(QStringLiteral("templateId")).toString(
            existing.value(QStringLiteral("templateId")).toString(
                templates.first().toObject().value(QStringLiteral("id")).toString()));
        QJsonObject packetTemplate;
        if (!templateId.isEmpty()) {
            const auto found = std::find_if(templates.cbegin(), templates.cend(),
                [&templateId](const QJsonValue& value) {
                    return value.toObject().value(QStringLiteral("id")).toString() == templateId;
                });
            if (found != templates.cend()) packetTemplate = found->toObject();
        }
        const QJsonArray packetFields = packetTemplate.value(QStringLiteral("fields")).toArray();
        QJsonArray matches;
        const QJsonObject values = source.value(QStringLiteral("values")).toObject();
        if (source.value(QStringLiteral("values")).isObject()) {
            for (const QJsonValue& fieldValue : packetFields) {
                const QJsonObject field = fieldValue.toObject();
                if (field.value(QStringLiteral("role")).toString()
                        != QStringLiteral("packet_identifier")) continue;
                const QString fieldName = field.value(QStringLiteral("name")).toString();
                if (!values.contains(fieldName)) continue;
                matches.append(QJsonObject{
                    {QStringLiteral("fieldId"), field.value(QStringLiteral("id"))},
                    {QStringLiteral("value"), parsedInteger(values.value(fieldName).toString())}});
            }
        } else if (source.value(QStringLiteral("match")).isArray()) {
            matches = source.value(QStringLiteral("match")).toArray();
        } else {
            matches = existing.value(QStringLiteral("match")).toArray();
        }
        QJsonObject packet = existing;
        packet.insert(QStringLiteral("name"), source.value(QStringLiteral("name")));
        packet.insert(QStringLiteral("templateId"), templateId);
        packet.insert(QStringLiteral("match"), matches);
        if (source.value(QStringLiteral("byte_order")).isString())
            packet.insert(QStringLiteral("byte_order"), source.value(QStringLiteral("byte_order")));
        else if (existing.contains(QStringLiteral("byte_order")))
            packet.insert(QStringLiteral("byte_order"), existing.value(QStringLiteral("byte_order")));
        if (source.value(QStringLiteral("condition")).isObject()) {
            QJsonObject normalized;
            if (ProtocolCondition::normalize(source.value(QStringLiteral("condition")).toObject(),
                                             &normalized)
                && !normalized.isEmpty()) {
                packet.insert(QStringLiteral("condition"), normalized);
            } else {
                packet.remove(QStringLiteral("condition"));
            }
        }
        packet.insert(QStringLiteral("id"),
                      stablePacketDefinitionId(packet, protocolIdentity));
        packets.append(packet);
    }
    model.insert(QStringLiteral("packets"), packets);
    return model;
}

QJsonObject TelemetryProtocolModel::withStablePacketDefinitionIds(
    const QJsonObject& input, const QString& protocolIdentity)
{
    QJsonObject model = input;
    QJsonArray normalized;
    const QRegularExpression positionalId(QStringLiteral("^packet_[0-9]+$"));
    for (const QJsonValue& value : model.value(QStringLiteral("packets")).toArray()) {
        QJsonObject packet = value.toObject();
        const QString id = packet.value(QStringLiteral("id")).toString().trimmed();
        packet.remove(QStringLiteral("legacy_id"));
        if (id.isEmpty() || positionalId.match(id).hasMatch()) {
            packet.insert(QStringLiteral("id"),
                          stablePacketDefinitionId(packet, protocolIdentity));
        }
        normalized.append(packet);
    }
    model.insert(QStringLiteral("packets"), normalized);
    return model;
}
