#include "TcService.h"
#include "testing/DispatchStop.h"
#include <QScopeGuard>
#include "RuntimeError.h"
#include "RequestGuard.h"
#include <QByteArrayList>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QFileInfo>
#include <chrono>
#include <memory>
#include <thread>
#ifdef Q_OS_WIN
#include <qt_windows.h>
#endif
#include <utility>
#include <QHostAddress>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QMessageAuthenticationCode>
#include <QSqlError>
#include <QSqlQuery>
#include <QtEndian>
#include <QUuid>
namespace vtsuite {
static qint64 steadyNowNs() {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}
static QString compact(const QJsonObject& o) { return QString::fromUtf8(QJsonDocument(o).toJson(QJsonDocument::Compact)); }
static QString sha(const QByteArray& bytes) { return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex()); }
static bool encodeStandardPrefix(const QJsonObject& config, QByteArray* bytes, QString* error);
// Missing standardEnvelope is the original, configurable-prefix EB65 layout.
// Never infer a frame layout from the prefix (legacy sites may use any prefix).
static QString standardEnvelope(const QJsonObject& config) {
  if (!config.contains("standardEnvelope")) return QStringLiteral("eb65");
  const auto layout = config.value("standardEnvelope").toString();
  require(layout == "eb65" || layout == "zlq_eb90" || layout == "dms_eb90" || layout == "sunwise_control",
    "INVALID_ENVELOPE", "标准接口外层封装无效，请重新选择封装格式。");
  return layout;
}
static bool validControlNode(const QString& node) {
  return node == "VXWORK" || node == "VXWORKB" || node == "VXWORKC" || node == "VXWORKBB";
}
static bool validControlFields(const QJsonObject& fields, bool requireSplit) {
  const auto inRange = [&](const char* key, int maximum) {
    const auto value = fields.value(key).toInt(-1);
    return value >= 0 && value <= maximum;
  };
  return inRange("function_id", 65535) && inRange("interface_id", 65535) && inRange("unit_id", 255)
      && ((!requireSplit && !fields.contains("split_994")) || fields.value("split_994").isBool());
}
static void validateEnvelope(const QJsonObject& config) {
  if (config.contains("completeDatagramOnly")) {
    require(config.value("completeDatagramOnly").isBool() &&
            (!config.value("completeDatagramOnly").toBool() ||
             (!config.value("interfaceId").toString().isEmpty() && !config.value("wrapStandard").toBool())),
            "INVALID_INTERFACE", "专用接口仅接受完整报文，不能重复封装。");
  }
  require(config.value("wrapStandard").isBool(), "INVALID_INTERFACE", "外层封装开关无效。");
  for (const auto key : {"controlPrefixHex","controlSuffixHex"}) {
    if (!config.contains(key)) continue;
    static const QRegularExpression hex(QStringLiteral("\\A(?:[0-9A-Fa-f]{2}){1,256}\\z"));
    require(config.value("standardEnvelope") == "sunwise_control" && hex.match(config.value(key).toString()).hasMatch(),
            "INVALID_ENVELOPE", "仅主控接口支持数据区前后缀，每项须为 1–256 个完整 HEX 字节。");
  }
  if (config.value("standardEnvelope") == "sunwise_control") {
    const auto node = config.value("controlNode").toString();
    require(config.value("wrapStandard").toBool()
            && !config.value("interfaceId").toString().isEmpty()
            && (!config.contains("controlNode") || validControlNode(node)),
            "INVALID_ENVELOPE", "主控封装或原终端标识无效。");
    require(!config.contains("controlSplit994") || config.value("controlSplit994").isBool(),
            "INVALID_ENVELOPE", "主控接口分帧设置无效。");
    if (config.contains("controlDefaults")) {
      const auto fields = config.value("controlDefaults").toObject();
      require(fields.size() == (fields.contains("split_994") ? 4 : 3)
              && validControlFields(fields, !config.contains("controlSplit994")), "INVALID_ENVELOPE",
              "请检查主控接口的分帧设置及默认功能号、接口号和部件号。");
    }
  } else require(!config.contains("controlNode") && !config.contains("controlDefaults") && !config.contains("controlSplit994"),
                 "INVALID_ENVELOPE", "仅主控专用封装可指定主控节点和默认参数。");
  if (standardEnvelope(config) == "eb65" && config.value("wrapStandard").toBool()) {
    QString error;
    if (!encodeStandardPrefix(config, nullptr, &error)) throw RuntimeError("STANDARD_PREFIX_INVALID", error);
  }
}
// A UUID determines the complete route. Only legacy references without an ID
// consult the old source tag. Never manufacture a destination for a new model.
static QJsonObject endpoint(const QJsonObject& settings, const QString& source, const QString& interfaceId = {}) {
  auto config = settings.value(source).toObject();
  if (!interfaceId.isEmpty()) {
    QJsonObject selected;
    const auto routes = settings.value("routes").toArray();
    for (const auto& route : routes) {
      const auto item = route.toObject();
      if (item.value("interfaceId").toString() != interfaceId) continue;
      require(selected.isEmpty() && !item.value("interfaceName").toString().trimmed().isEmpty(),
        "INTERFACE_CHANGED", "所选接口重复或缺少名称。");
      selected = item;
    }
    require(!selected.isEmpty(), "INTERFACE_CHANGED", "所选接口已移除，请重新选择。");
    config = selected;
  }
  const auto target = config.value("targetType").toString(source);
  require(target == "standard" || target == "dynamics", "INVALID_INTERFACE", "接口配置类型无效。");
  if (config.isEmpty() || config.value("deleted").toBool())
    return {{"targetType",target},{"deleted",true},{"enabled",false},{"wrapStandard",false},
            {"revision",settings.value("revision").toString("initial")}};
  // Older Profile settings are read-only migration input. The model-owned
  // record controls the interface; maxDatagramBytes is never user authority.
  config.remove("maxDatagramBytes");
  if (target == "standard") {
    if (!config.contains("standardPrefixEncoding")) config["standardPrefixEncoding"] = "hex";
    if (!config.contains("standardPrefix")) config["standardPrefix"] = "EB65EB65";
  }
  const auto revision = settings.value("revision").toString(settings.value(target).toObject().value("revision").toString());
  if (!revision.isEmpty()) config["revision"] = revision;
  config["targetType"] = target;
  QHostAddress address(config.value("host").toString());
  require(!address.isNull(), "INVALID_TARGET", "型号通信配置目标 IP 无效。");
  const auto mode = config.value("mode").toString();
  require(mode == "simulation" || mode == "real", "INVALID_INTERFACE_MODE", "型号通信配置的接口类型无效。");
  require(mode != "simulation" || address.isLoopback(), "SIMULATION_TARGET_REQUIRED", "仿真配置只能使用 loopback 地址。");
  const int port = config.value("port").toInt();
  require(port >= 1 && port <= 65535 && config.value("enabled").isBool() && config.value("wrapStandard").isBool(), "INVALID_INTERFACE", "型号通信配置端口或布尔字段无效。");
  validateEnvelope(config);
  return config;
}
QJsonObject TcService::interfaceConfiguration(const QString& modelId, const QString& targetType) const {
  require(targetType == "standard" || targetType == "dynamics", "INVALID_TARGET_TYPE", "当前协议的发送目标无效。"); return endpoint(getState(modelId, "interfaces"), targetType);
}
static bool encodeStandardPrefix(const QJsonObject& config, QByteArray* bytes, QString* error) {
  const auto encoding = config.value("standardPrefixEncoding").toString("hex").trimmed().toLower();
  const auto value = config.value("standardPrefix").toString("EB65EB65");
  if (value.isEmpty() || value.size() > 512) { if (error) *error = QStringLiteral("启用外层封装时前缀不能为空且最多 512 字符。"); return false; }
  if (encoding == QStringLiteral("hex")) {
    const auto compact = QString(value).remove(QRegularExpression(QStringLiteral("[\\s:_-]")));
    static const QRegularExpression completeBytes(QStringLiteral("^(?:[0-9a-fA-F]{2})+$"));
    if (!completeBytes.match(compact).hasMatch()) { if (error) *error = QStringLiteral("Hex 前缀须由完整字节组成，例如 EB65 EB65。"); return false; }
    if (bytes) *bytes = QByteArray::fromHex(compact.toLatin1());
  } else if (encoding == QStringLiteral("ascii")) {
    for (const auto character : value) if (character.unicode() > 127) { if (error) *error = QStringLiteral("ASCII 前缀只能包含 ASCII 字符。"); return false; }
    if (bytes) *bytes = value.toLatin1();
  } else { if (error) *error = QStringLiteral("前缀编码只支持 Hex 或 ASCII。"); return false; }
  if (error) error->clear();
  return true;
}
// Existing BIN metadata may predate explicit content semantics. A magic word
// alone is not evidence of an envelope: verify both the size and the trailer.
static bool completeEb90(const QByteArray& frame) {
  if (frame.size() < 28 || !frame.startsWith(QByteArray::fromHex("EB90EB90"))
      || qFromLittleEndian<quint32>(frame.constData() + 4) != quint32(frame.size() - 8)) return false;
  quint32 sum = 0;
  for (qsizetype i = 0; i < frame.size() - 4; ++i) sum += quint8(frame[i]);
  return sum == qFromLittleEndian<quint32>(frame.constData() + frame.size() - 4);
}
static bool completeStandardFrame(const QByteArray& frame, const QByteArray& prefix) {
  const auto offset = prefix.size();
  if (prefix.isEmpty() || frame.size() < offset + 8 || !frame.startsWith(prefix)
      || qFromBigEndian<quint32>(frame.constData() + offset) != quint32(frame.size() - offset)
      || frame[offset + 4] != 1 || frame[offset + 5] != 1) return false;
  quint16 sum = 0;
  for (qsizetype i = 0; i < frame.size() - 2; ++i)
    if (i < offset || i >= offset + 4) sum = quint16(sum + quint8(frame[i]));
  return sum == qFromBigEndian<quint16>(frame.constData() + frame.size() - 2);
}
// The DMS variant has different counter offsets and a separate bus header.
static QByteArray wrapDms(const QByteArray& payload) {
  QByteArray frame(28, char(0));
  frame.reserve(payload.size() + 32);
  frame.replace(0, 4, QByteArray::fromHex("EB90EB90"));
  qToLittleEndian<quint32>(quint32(payload.size() + 24), frame.data() + 4);
  qToLittleEndian<quint16>(0x00AA, frame.data() + 8);
  qToLittleEndian<quint32>(1, frame.data() + 10);
  qToLittleEndian<quint32>(1, frame.data() + 14);
  frame.replace(20, 8, QByteArray::fromHex("5315200000001104"));
  frame.append(payload);
  quint32 sum = 0;
  for (const auto byte : std::as_const(frame)) sum += quint8(byte);
  const auto checksum = qToLittleEndian(sum);
  frame.append(reinterpret_cast<const char*>(&checksum), sizeof(checksum));
  return frame;
}
static bool usesControlEnvelope(const QJsonObject& config) {
  return config.value("standardEnvelope") == "sunwise_control";
}

static int payloadReadLimit(const QJsonObject& config) {
  if (usesControlEnvelope(config)) return 65535; // Split payloads can span multiple datagrams.
  return QHostAddress(config.value("host").toString()).protocol() == QAbstractSocket::IPv6Protocol ? 65527 : 65507;
}
// Control bindings are indexed by resource. Two commands with identical
// payloads can have different control IDs.
static QJsonObject effectiveControl(const QJsonObject& metadata, const QJsonObject& config) {
  const auto original = metadata.value("vtcControl").toObject();
  const auto defaults = config.value("controlDefaults").toObject();
  const auto binding = metadata.contains("vtcControlOverride") ? metadata.value("vtcControlOverride").toObject()
                     : metadata.contains("vtcControl") ? original : defaults;
  require(validControlFields(binding, false), "VTC_CONTROL_REQUIRED",
          "请在指令或主控接口中设置有效的功能号、接口号和部件号。");
  // Existing interfaces had no independent split field. Preserve indexed
  // commands' original policy until that interface is explicitly configured.
  const bool legacySplit = metadata.contains("vtcNode")
      ? original.value("split_994").toBool() : defaults.value("split_994").toBool(true);
  const bool split = config.value("controlSplit994").toBool(legacySplit);
  return {{"node", config.value("controlNode")}, {"function_id", binding.value("function_id")},
          {"interface_id", binding.value("interface_id")}, {"unit_id", binding.value("unit_id")},
          {"split_994", split}};
}
// SunwiseSendFile uses Bus A, RT 17, SA 4. Old ZLQ routes and the
// customizable preset share the same wire encoder, including length and sum.
static QJsonObject fileInjectionControl() {
  return {{"function_id",5459},{"interface_id",32},{"unit_id",0},{"split_994",false}};
}
static bool fileInjectionRoute(const QJsonObject& config) {
  if (standardEnvelope(config) == "zlq_eb90") return true;
  if (!usesControlEnvelope(config) || config.value("controlPrefixHex").toString().compare("001104", Qt::CaseInsensitive)
      || config.contains("controlSuffixHex") || !config.contains("controlDefaults")) return false;
  const auto defaults = effectiveControl({}, config);
  const auto expected = fileInjectionControl();
  for (auto it = expected.begin(); it != expected.end(); ++it)
    if (defaults.value(it.key()) != it.value()) return false;
  return true;
}
static QByteArrayList controlDatagrams(const QByteArray& payload, const QJsonObject& binding) {
  const int function = binding.value("function_id").toInt();
  const int port = binding.value("interface_id").toInt();
  const int unit = binding.value("unit_id").toInt();
  require(!payload.isEmpty() && payload.size() <= 65535, "VTC_PAYLOAD_INVALID", "主控数据区长度应为 1–65535 字节。");
  const qsizetype width = binding.value("split_994").toBool() ? 994 : payload.size();
  const qsizetype count = (payload.size() + width - 1) / width;
  QByteArrayList frames;
  frames.reserve(count);
  for (qsizetype i = 0; i < count; ++i) {
    const auto length = qMin(width, payload.size() - i * width);
    QByteArray frame(25, char(0));
    frame.reserve(length + 29);
    frame.replace(0, 4, QByteArray::fromHex("EB90EB90"));
    qToLittleEndian<quint32>(quint32(length + 21), frame.data() + 4);
    qToLittleEndian<quint32>(quint32(count), frame.data() + 12);
    qToLittleEndian<quint32>(quint32(i + 1), frame.data() + 16);
    qToLittleEndian<quint16>(quint16(function), frame.data() + 20);
    qToLittleEndian<quint16>(quint16(port), frame.data() + 22);
    frame[24] = char(unit);
    frame.append(payload.constData() + i * width, length);
    quint32 sum = 0;
    for (const char byte : std::as_const(frame)) sum += quint8(byte);
    const auto checksum = qToLittleEndian(sum);
    frame.append(reinterpret_cast<const char*>(&checksum), sizeof(checksum));
    frames.append(std::move(frame));
  }
  return frames;
}

// Do not change the global Windows clock resolution. Sleep(5) alone can
// cost a full scheduler tick. Check elapsed time even on early wakeups.
static void waitAfterFragment() {
  constexpr auto gap = std::chrono::milliseconds(5);
  const auto deadline = std::chrono::steady_clock::now() + gap;
#ifdef Q_OS_WIN
  static thread_local const std::unique_ptr<void, decltype(&CloseHandle)> timer(
      CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                             TIMER_MODIFY_STATE | SYNCHRONIZE), &CloseHandle);
  if (timer) {
    LARGE_INTEGER due{};
    due.QuadPart = -std::chrono::duration_cast<std::chrono::nanoseconds>(gap).count() / 100;
    if (SetWaitableTimer(timer.get(), &due, 0, nullptr, nullptr, FALSE))
      WaitForSingleObject(timer.get(), 50);
  }
#endif
  // Also covers older Windows versions without high-resolution timers.
  std::this_thread::sleep_until(deadline);
}

// Joining is only for display and hashing. Each approved frame is written
// separately. A partial batch stops on its first failure and is never replayed.
static qint64 writeFrames(const TcService::DatagramWriter& writer, const QByteArrayList& frames,
                          const QJsonObject& config, const QJsonObject& control, QString* error, qint64& boundaryNs) {
  // The controller's split sender also holds the last frame for a one-part
  // transfer. Ordinary TC, bus commands and complete datagrams have no gap.
  const bool paced = frames.size() > 1 || control.value("split_994").toBool();
  qint64 total = 0;
  const auto host = config.value("host").toString();
  const auto port = quint16(config.value("port").toInt());
  for (qsizetype i = 0; i < frames.size(); ++i) {
    const auto& bytes = frames.at(i);
    // Only the final fragment can complete a physical command. Stamp before
    // the writer to retain same-millisecond loopback responses.
    if (i + 1 == frames.size()) boundaryNs = steadyNowNs();
    const auto written = writer(bytes, host, port, error);
    total += qMax<qint64>(written, 0);
    if (written != bytes.size()) {
      if (frames.size() > 1) *error = QStringLiteral("第 %1/%2 帧写入失败：%3").arg(i + 1).arg(frames.size()).arg(*error);
      break;
    }
    // Sunwise SzHelperZdy waits after each fragment, including the last.
    // Use a relative gap after successful writes, never catch up with a burst.
    if (paced) waitAfterFragment();
  }
  return total;
}
static QByteArrayList wireDatagrams(const QByteArray& payload, const QString& semantics,
                                   const QJsonObject& config, const QJsonObject& metadata) {
  const bool control = usesControlEnvelope(config);
  if (metadata.contains("vtcNode")) {
    const auto binding = metadata.value("vtcControl").toObject();
    require(validControlNode(binding.value("node").toString())
            && metadata.value("vtcNode") == binding.value("node") && validControlFields(binding, false),
            "VTC_CONTROL_UNSUPPORTED", "主控源包缺少有效索引，请重新登记指令目录。");
    require(metadata.value("catalogHash") == sha(payload), "RESOURCE_CHANGED", "主控源包与已登记的索引摘要不符。");
  }
  require(semantics == "command_payload" || semantics == "full_datagram", "PAYLOAD_SEMANTICS_REQUIRED", "发送前必须明确 BIN 内容语义。");
  require(!control || semantics == "command_payload", "ALREADY_WRAPPED", "主控封装只接受指令内容，请勿重复封装完整报文。");
  require(!config.value("deleted").toBool(), "INTERFACE_CHANGED", "所选接口已删除，请重新选择。");
  require(!config.value("completeDatagramOnly").toBool() || semantics == "full_datagram",
          "FULL_DATAGRAM_REQUIRED", "此接口只接收已封装的完整报文，请重新选择接口或核对 BIN 内容类型。");
  // Legacy dynamics endpoints ignored their wrap flag and carried no layout.
  const bool legacyRaw = config.value("targetType") == "dynamics" && !config.contains("standardEnvelope");
  if (legacyRaw || semantics == "full_datagram" || !config.value("wrapStandard").toBool()) return {payload};
  const auto layout = standardEnvelope(config);
  QByteArray prefix;
  QString error;
  if (!encodeStandardPrefix(config, &prefix, &error) && layout == "eb65")
    throw RuntimeError("STANDARD_PREFIX_INVALID", error);
  require(!completeEb90(payload) && !completeStandardFrame(payload, QByteArray::fromHex("EB65EB65"))
      && !completeStandardFrame(payload, prefix), "ALREADY_WRAPPED",
    "检测到长度和校验均正确的完整外层报文，已阻止重复封装。请将 BIN 内容设为“完整报文”或改用未封装的源包。");
  if (control) {
    const auto before = QByteArray::fromHex(config.value("controlPrefixHex").toString().toLatin1());
    const auto after = QByteArray::fromHex(config.value("controlSuffixHex").toString().toLatin1());
    // Imported, indexed commands already contain their data-area header.
    // Never infer this from the first bytes of an arbitrary, untagged BIN.
    require(!metadata.contains("vtcNode") || (before.isEmpty() && after.isEmpty()), "ALREADY_WRAPPED",
            "索引指令已含主控数据区，请选择不附加前后缀的主控接口。");
    return controlDatagrams(before + payload + after, effectiveControl(metadata, config));
  }
  if (layout == "zlq_eb90") return controlDatagrams(QByteArray::fromHex("001104") + payload, fileInjectionControl());
  if (layout == "dms_eb90") return {wrapDms(payload)};
  QByteArray wrapped = prefix; wrapped.append(QByteArray(4, char(0))); wrapped.append(QByteArray::fromHex("0101")); wrapped.append(payload);
  // Match the VTC wire rule. The checksum covers the zero-length placeholder;
  // the computed legacy length starts immediately after the full replacement
  // prefix, independent of that prefix's byte length.
  quint16 sum = 0; for (const char byte : wrapped) sum = quint16(sum + quint8(byte));
  const quint32 length = quint32(payload.size() + 8); const auto offset = prefix.size();
  wrapped[offset] = char(length >> 24); wrapped[offset + 1] = char(length >> 16); wrapped[offset + 2] = char(length >> 8); wrapped[offset + 3] = char(length);
  wrapped.append(char(sum >> 8)); wrapped.append(char(sum)); return {wrapped};
}
QByteArrayList TcService::validateEditInterface(const QString& model, const QJsonObject& meta, const QByteArray& bytes,
                                      const QString& id, const QString& revision, bool injection) const {
  const auto target = meta.value("targetType").toString();
  const auto config = endpoint(getState(model,"interfaces"), target, id == target ? QString() : id);
  require(config.value("enabled").toBool() && !revision.isEmpty() && config.value("revision") == revision,
          "INTERFACE_CHANGED", "默认接口已停用或发生变化，请重新选择。");
  if (meta.contains("vtcNode") && config.value("wrapStandard").toBool()) {
    const auto layout = standardEnvelope(config);
    require(layout != "zlq_eb90" && layout != "dms_eb90", "ALREADY_WRAPPED",
            "索引指令已含主控数据区，请选择不附加前后缀的主控接口。");
  }
  if (injection)
    require(config.value("wrapStandard").toBool()
            && fileInjectionRoute(config) && meta.value("payloadSemantics") == "command_payload",
            "INTERFACE_CHANGED", "请选择闭环注入接口（主控 EB90、00 11 04、5459/32/0、单帧）或原 ZLQ 接口。");
  const auto frames = wireDatagrams(bytes, meta.value("payloadSemantics").toString(), config, meta);
  const int limit = QHostAddress(config.value("host").toString()).protocol() == QAbstractSocket::IPv6Protocol ? 65527 : 65507;
  for (const auto& frame : frames) require(frame.size() <= limit, "DATAGRAM_TOO_LARGE", "封装后超出接口数据报长度限制。");
  return frames;
}

QJsonObject TcService::interfaces(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  const auto target = p.value("targetType").toString("standard"); require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "目标必须是 standard 或 dynamics。");
  auto settings = getState(m.id, "interfaces");
  if (method == "tc.interface.list") {
    QJsonArray items;
    for (const auto key : {"standard", "dynamics"}) {
      const auto value = endpoint(settings, key);
      if (!value.value("deleted").toBool()) items.append(QJsonObject{{"targetType",key},{"configuration",value}});
    }
    return {{"status","OK"},{"interfaces",items},{"persisted",m.interfaceConfigurations.isEmpty() && !settings.isEmpty()}};
  }
  auto config = endpoint(settings, target, p.value("interfaceId").toString());
  if (method == "tc.interface.describe" || method == "tc.interface.check") return {{"status", "OK"}, {"targetType", target}, {"configuration", config}, {"deviceConnectionVerified", false}};
  if (method == "tc.interface.review" || method == "tc.interface.update") {
    require(p.value("configuration").isObject(), "INVALID_ARGUMENT", "接口修改需要 configuration 对象。");
    const auto patch = p.value("configuration").toObject();
    if (config.value("deleted").toBool()) {
      config.remove("deleted");
      config["enabled"] = true;
    }
    if (patch.contains("interfaceId")) {
      require(p.value("externalStorage").toBool() && !QUuid(patch.value("interfaceId").toString()).isNull()
        && !patch.value("interfaceName").toString().trimmed().isEmpty() && patch.value("targetType") == target,
        "INVALID_INTERFACE", "自定义接口必须属于当前型号且有标识与名称。");
      config = {{"targetType", target}, {"interfaceId", patch.value("interfaceId")}, {"interfaceName", patch.value("interfaceName")}};
    }
    if (p.value("externalStorage").toBool() && !patch.contains("interfaceId")) {
      config.remove("deleted");
      config.remove("interfaceName");
      if (!patch.value("interfaceName").toString().trimmed().isEmpty()) config["interfaceName"] = patch.value("interfaceName");
    }
    if (patch.contains("completeDatagramOnly")) config["completeDatagramOnly"] = patch["completeDatagramOnly"];
    for (const auto& key : {"host", "port", "mode", "enabled", "wrapStandard"}) if (patch.contains(key)) config[key] = patch[key];
    if (patch.contains("controlNode")) config["controlNode"] = patch["controlNode"];
    if (patch.contains("controlDefaults")) config["controlDefaults"] = patch["controlDefaults"];
    for (const auto key : {"controlSplit994", "controlPrefixHex", "controlSuffixHex"})
      if (patch.contains(key)) config[key] = patch[key];
    if (patch.contains("standardEnvelope")) config["standardEnvelope"] = patch["standardEnvelope"];
    if (target == "standard") for (const auto& key : {"standardPrefix", "standardPrefixEncoding"}) if (patch.contains(key)) config[key] = patch[key];
    validateEnvelope(config);
    QHostAddress address(config.value("host").toString()); require(!address.isNull(), "INVALID_TARGET", "发送目标必须是明确的 IP 地址。");
    const auto mode = config.value("mode").toString(); require(mode == "simulation" || mode == "real", "INVALID_INTERFACE_MODE", "接口必须区分 simulation 与 real。");
    require(mode != "simulation" || address.isLoopback(), "SIMULATION_TARGET_REQUIRED", "仿真接口只允许 loopback 地址。");
    const int port = config.value("port").toInt(); require(port > 0 && port <= 65535, "INVALID_INTERFACE", "UDP 端口必须为 1–65535。");
    const auto expectedRevision = p.value("expectedRevision").toString();
    const auto binding = compact({{"operation", "tc.interface.update"}, {"modelId", m.id}, {"targetType", target}, {"expectedRevision", expectedRevision}, {"configuration", config}});
    if (method == "tc.interface.review") return {{"status", "REVIEW_REQUIRED"}, {"bindingMessage", binding}, {"configuration", config}};
    if (mode == "real") {
      const auto proof = QString::fromLatin1(QMessageAuthenticationCode::hash(binding.toUtf8(), operatorSecret_.toUtf8(), QCryptographicHash::Sha256).toHex());
      require(p.value("operatorProof").toString() == proof && p.value("bindingMessage").toString() == binding, "HUMAN_APPROVAL_REQUIRED", "真实接口修改需要受控人工确认，Agent 参数不能授权。");
    }
    const auto currentRevision = settings.contains("revision") ? settings.value("revision") : endpoint(settings, target).value("revision");
    if (p.contains("expectedRevision")) require(p.value("expectedRevision") == currentRevision, "VERSION_CONFLICT", "接口配置已改变。");
    config.remove("maxDatagramBytes");
    config["revision"] = QUuid::createUuid().toString(QUuid::WithoutBraces); settings[target] = config;
    settings["revision"] = QUuid::createUuid().toString(QUuid::WithoutBraces);
    if (p.value("externalStorage").toBool()) {
      // The Host performs the model-file CAS after this Native approval. Do
      // not write the legacy Profile store or record a committed-change event
      // before that atomic model-owned save succeeds.
    } else {
      settings[target] = endpoint(settings, target);
      putState(m.id, "interfaces", settings);
      event(scope, "tc.interface.updated", "OK", "发送接口配置已更新，旧请求授权不可用于新配置。", {{"target", config}, {"targetType", target}});
    }
    return {{"status", "OK"}, {"configuration", config}, {"targetType", target}};
  }
  throw RuntimeError("METHOD_NOT_FOUND", "未知接口 API。");
}
// Only fields with an effect on the reviewed command belong in this snapshot.
// Verifying the same file again updates timestamps without invalidating a review.
static QJsonObject reviewedBinMetadata(const QJsonObject& metadata) {
  QJsonObject snapshot;
  for (const auto key : {"targetType", "payloadSemantics", "commandCode", "commandName", "category", "catalogHash", "vtcNode", "vtcControl", "vtcControlOverride", "editRevision"})
    if (metadata.contains(key)) snapshot[key] = metadata.value(key);
  return snapshot;
}
// Only take a control binding from an activated protocol or verified artifact.
// Never use a client-supplied node or field identifier for a logical command.
static QJsonObject controlMetadata(const vtc::CommandDefinition* definition, const QString& hash) {
  if (!definition || !definition->metadata.contains("sunwise_control")) return {};
  const auto binding = definition->metadata.value("sunwise_control").toObject();
  return {{"vtcNode", binding.value("node").toString()}, {"vtcControl", binding}, {"catalogHash", hash}};
}
static QJsonArray frameSizes(const QByteArrayList& frames) {
  QJsonArray sizes;
  for (const auto& frame : frames) sizes.append(frame.size());
  return sizes;
}
TcService::PreparedDatagram TcService::prepareDatagram(const QJsonObject& p, const ResourceScope& scope, TcModel& m, QJsonArray* fields) {
  require(int(p.contains("resourceId")) + int(p.contains("artifactId")) + int(p.contains("protocolResourceId")) == 1,
          "INVALID_ARGUMENT", "请指定唯一的指令、产物或 BIN 来源。");
  const auto interfaceId = p.value("interfaceId").toString();
  require(!p.contains("interfaceId") || !interfaceId.isEmpty(), "INVALID_INTERFACE", "未指定有效的接口。");
  PreparedDatagram prepared;
  auto& [payload, bytes, target, semantics, sourcePath, sourceVersion, protocolVersion,
    commandName, commandId, input, parameters, configuration, datagramSizes, bNumber] = prepared;
  if (p.contains("artifactId")) {
    const auto* artifact = m.catalog.findBinaryByResourceId(p.value("artifactId").toString()); require(artifact != nullptr, "ARTIFACT_NOT_FOUND", "工程产物不属于当前型号。");
    target = artifact->targetType;
    const int readLimit = payloadReadLimit(endpoint(getState(m.id, "interfaces"), target, interfaceId));
    require(artifact->resourceSize <= quint64(readLimit), "DATAGRAM_TOO_LARGE", "工程产物超过 UDP 数据报协议上限。");
    vtc::ArtifactService service(&m.catalog, m.catalogPath); QJsonObject meta; QString error; require(service.read(artifact->commandId, &meta, &payload, &error, false), "ARTIFACT_VERIFY_FAILED", error); semantics = vtc::effectiveBinaryPayloadSemantics(*artifact); sourceVersion = sha(payload); input = {{"artifactId", artifact->commandId}};
    input["binMetadata"] = controlMetadata(artifact, sourceVersion);
    commandName = artifact->name; commandId = artifact->metadata.value("source_command_id").toString(); parameters = artifact->metadata.value("parameters").toObject();
  } else if (p.contains("resourceId")) {
    sourcePath = scope.resolveKind(p.value("resourceId").toString(), "command_library");
    const auto described = bin("tc.bin.metadata.get", p, scope, m);
    require(!interfaceId.isEmpty() || described.value("targetStored").toBool() || p.contains("targetType"),
            "INTERFACE_REQUIRED", "此 BIN 没有发送接口，请先选择接口。");
    const auto info = described.value("metadata").toObject();

    target = info.value("targetType").toString();
    const int readLimit = payloadReadLimit(endpoint(getState(m.id, "interfaces"), target, interfaceId));
    require(info.contains("editRevision") || QFileInfo(sourcePath).size() <= readLimit, "DATAGRAM_TOO_LARGE", "BIN 超过 UDP 数据报协议上限，不会读取后截断发送。"); payload = workingBin(m.id, p.value("resourceId").toString(), sourcePath, info, readLimit); require(!payload.startsWith("VTCBIN01"), "BIN_CONTAINER_NOT_PHYSICAL", "BIN 容器不能作为一个物理报文发送，请选择其中的独立指令。"); sourceVersion = sha(payload);
    if (p.contains("expectedVersion")) require(p.value("expectedVersion").toString() == sourceVersion, "RESOURCE_CHANGED", "BIN 已变化，旧预览失效。");
    require(!info.contains("catalogHash") || info.value("catalogHash").toString() == sourceVersion,
      "RESOURCE_CHANGED", "成品指令的 BIN 内容已变化，请重新核对并保存成品指令。");
    semantics = info.value("payloadSemantics").toString();
    input = {{"resourceId", p.value("resourceId")}, {"binMetadata", reviewedBinMetadata(info)}};
    // Only an indexed workbook entry can identify the spreadsheet content.
    // Do not infer this from a numeric code or the first bytes of an arbitrary BIN.
    static const QRegularExpression bIndex(QStringLiteral("^SW_XLSX_MENU_([0-9]+)$"));
    const auto match = bIndex.match(info.value("sourceCommandId").toString());
    if (match.hasMatch() && info.value("catalogHash") == sourceVersion && info.contains("vtcNode") &&
        info.value("vtcControl").toObject().value("unit_id").toInt(-1) == 0)
      bNumber = info.value("bNumber").toString(match.captured(1));
    if (fields && !bNumber.isEmpty() && semantics == "command_payload" &&
        payload.size() > 3 && payload.startsWith(QByteArray::fromHex("001101"))) {
      fields->append(QJsonObject{{"name", "B 令前缀"}, {"fieldIndex", 0}, {"offset", 0}, {"length", 3}});
      fields->append(QJsonObject{{"name", "B 令原码"}, {"fieldIndex", 1}, {"offset", 3}, {"length", payload.size()-3}});
    }
    commandName = info.value("commandName").toString().trimmed();
    if (commandName.isEmpty()) commandName = QFileInfo(sourcePath).fileName();
    commandId = info.value("commandCode").toString();
    if (commandId.isEmpty()) commandId = info.value("sourceCommandId").toString();
  } else {
    const auto r = preview(m, scope, p);
    require(!r.sendabilityKnown || r.sendable, "COMMAND_NOT_SENDABLE", r.sendabilityMessage.isEmpty() ? QStringLiteral("Native Core 将此指令标为不可发送。") : r.sendabilityMessage);
    payload = r.encoded; target = r.targetType; semantics = "command_payload"; auto& doc = document(m, scope, p.value("protocolResourceId").toString()); protocolVersion = doc.version; input = p; input.remove("scope"); input.remove("protocolVersion"); input.remove("deadlineUtcMs");
    commandId = p.value("commandId").toString(); const auto* definition = m.catalog.findLogical(commandId); if (definition) commandName = definition->name; parameters = r.parameters;
    input["binMetadata"] = controlMetadata(definition, sha(payload));
    // Use this exact encoding pass. Dynamic lengths and packed fields may differ from the protocol definition.
    if (fields) {
      for (const auto& s : r.segments) {
        if (s.length <= 0 || s.offset < 0 || s.offset + s.length > payload.size()) continue;
        fields->append(QJsonObject{{"name", s.name}, {"role", s.role}, {"fieldIndex", s.fieldIndex < 0 ? int(fields->size()) : s.fieldIndex},
                                   {"offset", s.offset}, {"length", s.length}});
      }
    }
    if (definition) for (const auto& field : definition->fields) {
      const auto value = vtc::resolvedInputValue(field);
      if (field.inputMode.compare("fixed", Qt::CaseInsensitive) == 0 || !parameters.contains(field.name)) if (!value.isUndefined() && !value.isNull()) parameters[field.name] = value;
    }
  }
  require(!payload.isEmpty(), "EMPTY_PAYLOAD", "空报文不能发送。"); require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "必须设置 BIN/指令发送目标。");
  require(!interfaceId.isEmpty() || !p.contains("targetType") || p.value("targetType").toString() == target, "TARGET_METADATA_CONFLICT", "BIN 发送目标与保存的元数据不一致，请先通过 metadata API 更新目标。");
  const auto meta = input.value("binMetadata").toObject();
  if (!meta.contains("vtcNode") && (meta.contains("vtcControl") || meta.contains("vtcControlOverride")))
    require(!interfaceId.isEmpty() || !p.value("interfaceRevision").toString().isEmpty(),
            "INTERFACE_REQUIRED", "此指令已配置主控封装参数，请先明确选择发送接口。");
  const auto config = endpoint(getState(m.id, "interfaces"), target, interfaceId);
  require(!config.value("deleted").toBool(), "INTERFACE_CHANGED", "请先选择已配置的发送接口。");
  if (p.contains("interfaceRevision")) require(config.value("revision") == p.value("interfaceRevision"),
    "INTERFACE_CHANGED", "待发区接口已变化，请重新选择。");
  configuration = config;
  const QHostAddress address(configuration.value("host").toString());
  const auto logicalHash = sha(payload);
  if (p.contains("expectedPayloadHash")) require(p.value("expectedPayloadHash").toString() == logicalHash, "PREVIEW_CHANGED", "报文或参数已经变化，旧预览不可用于发送。");
  const auto frames = wireDatagrams(payload, semantics, configuration, meta);
  bytes = frames.join();
  datagramSizes = frameSizes(frames);
  const int udpLimit = address.protocol() == QAbstractSocket::IPv6Protocol ? 65527 : 65507;
  for (const auto& frame : frames) require(frame.size() <= udpLimit, "DATAGRAM_TOO_LARGE", "实际封装报文超过 UDP 数据报协议上限，不会截断或发送。");
  return prepared;
}
static QJsonObject reviewLayout(const QJsonObject& config, int size, const QJsonArray& sizes,
                                const QJsonArray& fields);
// Both callers have durably claimed the request before entering this function.
// Once the writer is entered, no exception can prove that no bytes were sent.
static QString dispatchJournaled(EventStore& events, const ResourceScope& scope, const QString& requestId,
                                 QJsonObject& record, const TcService::DatagramWriter& writer,
                                 const QByteArrayList& frames, qsizetype totalBytes,
                                 const std::function<void(bool)>& publish, const QJsonObject& recordingContext = {}) {
  record["sentAtNs"] = QString::number(QDateTime::currentMSecsSinceEpoch() * qint64(1000000));
  record["sentMonotonicNs"] = QString::number(steadyNowNs());
  try {
    QString error;
    qint64 boundaryNs = 0;
    const auto written = writeFrames(writer, frames, record.value("target").toObject(),
                                     record.value("vtcControl").toObject(), &error, boundaryNs);
    record["responseBoundaryNs"] = QString::number(boundaryNs);
    const bool sent = written == totalBytes;
    const auto state = sent ? QStringLiteral("LOCAL_UDP_WRITTEN") : QStringLiteral("LOCAL_SEND_FAILED");
    record["state"] = state;
    record["bytesWritten"] = double(qMax<qint64>(written, 0));
    if (!sent) record["error"] = error;
    events.finishSend(scope.modelId, requestId, state, record, [&] { publish(sent); });
    return state;
  } catch (const RuntimeError& e) {
    record["causeCode"] = e.code;
  } catch (...) {
    record["causeCode"] = "DISPATCH_EXCEPTION";
  }
  const auto message = QStringLiteral("发令结果无法确认，请人工核对设备状态和发令记录。不会自动重发。");
  try {
    events.markSendUncertain(scope.modelId, requestId, record, message,
                             scope.actor.value("kind").toString("api"), recordingContext);
  } catch (...) {
    // A second storage failure leaves LOCAL_SENDING for startup recovery. The
    // operator still needs the original uncertain result, not a retryable SQL error.
    record["journalPending"] = true;
  }
  return QStringLiteral("STATE_UNCERTAIN");
}
QJsonObject TcService::send(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  const auto requestId = p.value("requestId").toString(); require(!requestId.isEmpty() && requestId.size() <= 128, "REQUEST_ID_REQUIRED", "发送必须提供稳定且不超过 128 字符的 requestId。");
  auto load = [&]() -> QJsonObject { QSqlQuery q(events_.database()); q.prepare("SELECT modelId,state,body FROM send_requests WHERE requestId=?"); q.addBindValue(requestId); require(q.exec(), "STATE_STORE_ERROR", q.lastError().text()); if (!q.next()) return {}; require(q.value(0).toString() == m.id, "MODEL_SCOPE_DENIED", "发送请求不属于当前型号。"); auto record = QJsonDocument::fromJson(q.value(2).toByteArray()).object(); record["state"] = q.value(1).toString(); return record; };
  auto save = [&](const QJsonObject& record) {
    QSqlQuery q(events_.database());
    q.prepare("INSERT INTO send_requests(requestId,modelId,state,body) VALUES(?,?,?,?) "
              "ON CONFLICT(requestId) DO UPDATE SET state=excluded.state,body=excluded.body "
              "WHERE send_requests.modelId=excluded.modelId AND send_requests.state IN ('PENDING_AUTH','LOCAL_SENDING')");
    q.addBindValue(requestId);
    q.addBindValue(m.id);
    q.addBindValue(record.value("state").toString());
    q.addBindValue(compact(record));
    require(q.exec() && q.numRowsAffected() == 1, "STATE_STORE_ERROR", "无法持久化发令请求，未发送。");
  };
  auto visible = [](QJsonObject record) { record.remove("localReview"); record.remove("payloadBase64"); record.remove("intent"); record.remove("input"); record.remove("sourcePath"); return record; };
  auto record = load();
  // TC runs serially. A later call can only observe LOCAL_SENDING if the
  // previous dispatch could not persist either its result or its alert.
  if (record.value("state") == "LOCAL_SENDING") {
    record["state"] = "STATE_UNCERTAIN";
    record["errorCode"] = "STATE_UNCERTAIN";
    record["deviceResult"] = "UNKNOWN";
    record["journalPending"] = true;
  }
  auto sendEvent = [&](const QString& type, const QString& status, const QString& summary, QJsonObject details) {
    auto auditScope = scope; const auto saved = record.value("correlation").toObject(); if (!saved.isEmpty()) auditScope.correlation = saved;
    // Event details are the immutable send-time snapshot, never a reread of a BIN.
    for (const auto& key : {"commandName", "commandId", "parameters", "datagramCount", "datagramSizes", "bNumber", "vtcControl", "commandHex", "hex", "review_layout", "target", "targetType", "semantics", "deviceResult", "error", "errorCode", "sentAtNs", "sentMonotonicNs"}) if (record.contains(key) && !details.contains(key)) details[key] = record[key];
    event(auditScope, type, status, summary, details);
  };
  if (method == "tc.command.status" || method == "tc.send.review") { require(!record.isEmpty(), "REQUEST_NOT_FOUND", "发送请求不存在。"); return {{"status", "OK"}, {"request", visible(record)}}; }
  if (method == "tc.command.abort") {
    require(!record.isEmpty(), "REQUEST_NOT_FOUND", "发送请求不存在。"); const auto state = record.value("state").toString();
    if (state == "PENDING_AUTH") {
      // Retain the terminal state for idempotency, without a new command-log event.
      record["state"] = "CANCELLED";
      save(record);
      if (!record.value("localReview").toBool()) events_.invalidatePendingSend(m.id);
    }
    return {{"status", "OK"}, {"request", visible(record)}, {"recalled", false}};
  }
  if (method != "tc.send.confirm") {
    require(method == "tc.send.prepare" || method == "tc.command.send" || method == "tc.bin.send" || method == "tc.artifact.send", "METHOD_NOT_FOUND", "未知发送 API。");
    QJsonObject intent{{"modelId", m.id}}; for (const auto& key : {"protocolResourceId", "commandId", "parameters", "resourceId", "artifactId", "targetType", "interfaceId", "interfaceRevision", "expectedVersion", "expectedPayloadHash", "validityMs", "runId", "stepId"}) if (p.contains(key)) intent[key] = p[key];
    if (!record.isEmpty()) { require(record.value("intent").toString() == compact(intent), "REQUEST_ID_CONFLICT", "requestId 已绑定其他报文或参数，不能重复用于新发送。"); return {{"status", "EXISTING_REQUEST"}, {"request", visible(record)}}; }
    QJsonArray fields;
    const auto prepared = prepareDatagram(p, scope, m, &fields);
    const auto& [payload, bytes, target, semantics, sourcePath, sourceVersion, protocolVersion,
      commandName, commandId, input, parameters, config, datagramSizes, bNumber] = prepared;
    require(config.value("enabled").toBool(), "INTERFACE_DISABLED", "发送接口已禁用。");
    const auto logicalHash = sha(payload);
    const auto validity = p.value("validityMs").toInt(5 * 60 * 1000); require(validity > 0 && validity <= 5 * 60 * 1000, "INVALID_VALIDITY", "授权有效期必须为 1–300000ms。");
    const auto expires = double(QDateTime::currentMSecsSinceEpoch() + validity);
    QJsonObject binding{{"modelId", m.id}, {"requestId", requestId}, {"payloadHash", sha(bytes)}, {"targetType", target}, {"target", config}, {"action", "udp.writeDatagram"}, {"expiresUtcMs", expires}, {"correlation", scope.correlation}, {"nonce", QUuid::createUuid().toString(QUuid::WithoutBraces)}};
    record = {{"correlation", scope.correlation}, {"requestId", requestId}, {"modelId", m.id}, {"state", "PENDING_AUTH"}, {"intent", compact(intent)}, {"bindingMessage", compact(binding)}, {"binding", binding}, {"payloadHash", sha(bytes)}, {"logicalPayloadHash", logicalHash}, {"payloadBase64", QString::fromLatin1(bytes.toBase64())}, {"hex", vtc::CommandEncoder::hex(bytes)}, {"totalBytes", bytes.size()}, {"input", input}, {"sourcePath", sourcePath}, {"sourceVersion", sourceVersion}, {"protocolResourceVersion", protocolVersion}, {"targetType", target}, {"target", config}, {"semantics", semantics}, {"deviceResult", "UNKNOWN"}};
    record["review_layout"] = reviewLayout(config, int(payload.size()), datagramSizes, fields);
    record["datagramCount"] = datagramSizes.size();
    record["datagramSizes"] = datagramSizes;
    if (!bNumber.isEmpty()) record["bNumber"] = bNumber;
    if (usesControlEnvelope(config)) record["vtcControl"] = effectiveControl(input.value("binMetadata").toObject(), config);
    record["commandName"] = commandName; record["commandId"] = commandId; record["parameters"] = parameters; record["commandHex"] = vtc::CommandEncoder::hex(payload);
    // The desktop owns its review dialog. Only external requests need an
    // approval inbox entry. Persist both for binding checks and retry safety.
    const bool localReview = scope.actor.value("kind") == "ui";
    record["localReview"] = localReview;
    save(record);
    if (!localReview) sendEvent("tc.send.requested", "PENDING_AUTH", "发送请求已创建，等待人工授权。", {{"requestId", requestId}, {"payloadHash", sha(bytes)}, {"target", config}, {"bytes", bytes.size()}});
    return {{"status", "PENDING_AUTH"}, {"request", visible(record)}};
  }
  require(!record.isEmpty(), "REQUEST_NOT_FOUND", "发送请求不存在。");
  if (record.value("state") != "PENDING_AUTH") return {{"status", "EXISTING_REQUEST"}, {"request", visible(record)}};
  const auto binding = record.value("bindingMessage").toString();
  const auto proof = QString::fromLatin1(QMessageAuthenticationCode::hash(binding.toUtf8(), operatorSecret_.toUtf8(), QCryptographicHash::Sha256).toHex());
  require(!operatorSecret_.isEmpty() && p.value("bindingMessage").toString() == binding && p.value("operatorProof").toString() == proof, "HUMAN_APPROVAL_REQUIRED", "发送需要绑定当前请求的人工授权，approved=true 无效。");
  const auto decision = p.value("decision").toString(); require(decision == "approve" || decision == "deny", "INVALID_ARGUMENT", "确认必须为 approve 或 deny。");
  if (decision == "deny") {
    record["state"] = "AUTH_REJECTED";
    save(record);
    sendEvent(record.value("localReview").toBool() ? "tc.review.rejected" : "tc.send.authorization",
              "AUTH_REJECTED", "人工拒绝发送。", {{"requestId", requestId}});
    return {{"status", "AUTH_REJECTED"}, {"request", visible(record)}};
  }
  require(QDateTime::currentMSecsSinceEpoch() < record.value("binding").toObject().value("expiresUtcMs").toDouble(), "APPROVAL_EXPIRED", "发送请求已过期，请重新预览和创建请求。");
  try {
    const auto target = record.value("targetType").toString(); const auto config = endpoint(getState(m.id, "interfaces"), target, record.value("target").toObject().value("interfaceId").toString());
    require(config == record.value("target").toObject(), "INTERFACE_CHANGED", "接口配置已变化，旧授权失效。");
    require(config.value("enabled").toBool(), "INTERFACE_DISABLED", "接口已禁用。");
    const auto input = record.value("input").toObject();
    if (input.contains("resourceId")) {
      const auto file = scope.resolveKind(input.value("resourceId").toString(), "command_library");
      const auto snapshot = input.value("binMetadata").toObject();
      const auto actual = snapshot.contains("editRevision")
        ? sha(workingBin(m.id, input.value("resourceId").toString(), file, getState(m.id,"bin-meta:" + input.value("resourceId").toString()),payloadReadLimit(config)))
        : fileVersion(file, payloadReadLimit(config));
      require(actual == record.value("sourceVersion").toString(), "RESOURCE_CHANGED", "发送前 BIN 文件已变化。");
      auto q = p; q["targetType"] = target; q["resourceId"] = input.value("resourceId"); const auto meta = bin("tc.bin.metadata.get", q, scope, m).value("metadata").toObject(); require(reviewedBinMetadata(meta) == input.value("binMetadata").toObject(), "BIN_METADATA_CHANGED", "成品指令、BIN 目标或内容语义已变化，旧授权失效。");
    } else if (input.contains("artifactId")) {
      const auto* artifact = m.catalog.findBinaryByResourceId(input.value("artifactId").toString()); require(artifact && artifact->targetType == record.value("targetType").toString() && vtc::effectiveBinaryPayloadSemantics(*artifact) == record.value("semantics").toString(), "BIN_METADATA_CHANGED", "产物发送目标或内容语义已变化。");
      vtc::ArtifactService service(&m.catalog, m.catalogPath); QJsonObject metadata; QByteArray actual; QString error;
      require(service.read(input.value("artifactId").toString(), &metadata, &actual, &error, false), "ARTIFACT_VERIFY_FAILED", error); require(sha(actual) == record.value("sourceVersion").toString(), "RESOURCE_CHANGED", "产物已变化。");
      require(controlMetadata(artifact, sha(actual)) == input.value("binMetadata").toObject(), "BIN_METADATA_CHANGED", "产物的主控绑定已变化。");
    } else {
      auto& doc = document(m, scope, input.value("protocolResourceId").toString()); require(doc.version == record.value("protocolResourceVersion").toString(), "PROTOCOL_CHANGED", "协议已变化。"); const auto current = preview(m, scope, input); require(sha(current.encoded) == record.value("logicalPayloadHash").toString(), "PREVIEW_CHANGED", "参数或编码结果已变化。");
      require(controlMetadata(m.catalog.findLogical(input.value("commandId").toString()), sha(current.encoded))
              == input.value("binMetadata").toObject(), "PREVIEW_CHANGED", "主控指令的目标或绑定已变化。");
    }
    const auto bytes = QByteArray::fromBase64(record.value("payloadBase64").toString().toLatin1()); require(sha(bytes) == record.value("payloadHash").toString(), "REQUEST_CORRUPT", "持久化发送报文校验失败。");
    const auto logical = QByteArray::fromHex(record.value("commandHex").toString().toLatin1());
    const auto frames = wireDatagrams(logical, record.value("semantics").toString(), config, input.value("binMetadata").toObject());
    require(sha(logical) == record.value("logicalPayloadHash").toString() && frames.join() == bytes,
      "REQUEST_CORRUPT", "已审核报文与指令内容或封装配置不符，请重新预览。");
    QHostAddress destination(config.value("host").toString()); const int udpLimit = destination.protocol() == QAbstractSocket::IPv6Protocol ? 65527 : 65507;
    for (const auto& frame : frames) require(frame.size() <= udpLimit, "DATAGRAM_TOO_LARGE", "报文超过 UDP 数据报协议上限。");
    const auto controlLease = claimControl();
    RequestGuard::checkpoint(); sendEvent("tc.send.authorization", "AUTH_CONFIRMED", "人工授权已确认。", {{"requestId", requestId}, {"payloadHash", record.value("payloadHash")}, {"target", config}});
    record["state"] = "LOCAL_SENDING"; save(record);
    RequestGuard::checkpoint();
    const auto state = dispatchJournaled(events_, scope, requestId, record, datagramWriter_, frames, bytes.size(),
      [&](bool sent) {
        sendEvent(sent ? "tc.send.udpWritten" : "tc.send.failed", record.value("state").toString(),
                  sent ? "本机 UDP 已写入；设备执行结果未知。" : "本机 UDP 写入失败。",
                  {{"requestId", requestId}, {"payloadHash", record.value("payloadHash")},
                   {"bytesWritten", record.value("bytesWritten")}});
      });
    if (state == "STATE_UNCERTAIN")
      return {{"status", state}, {"code", state}, {"message", record.value("error")}, {"request", visible(record)}};
    return {{"status", state}, {"request", visible(record)}};
  } catch (const RuntimeError& e) {
    record["state"] = e.code == "REQUEST_CANCELLED" ? "CANCELLED" : "LOCAL_SEND_FAILED";
    record["errorCode"] = e.code; record["error"] = e.message; save(record); sendEvent("tc.send.failed", e.code, e.message, {{"requestId", requestId}}); throw;
  }
}
// Offsets refer to the concatenated wire bytes used by review. Project the actual
// encoder ranges into each data slice, including a field crossing a 994-byte split.
// A BIN has no inferred inner protocol. Only its known envelope is subdivided.
static QJsonObject reviewLayout(const QJsonObject& config, int size, const QJsonArray& sizes,
                                const QJsonArray& fields) {
  QJsonObject layout{{"datagram_sizes", sizes}};
  if (!fields.isEmpty()) layout["field_map"] = fields;
  if (sizes.size() == 1 && sizes.first().toInt() == size) return layout;

  QJsonArray wire;
  int pos = 0;
  const auto add = [&](int length, int index, const QString& label) {
    if (length <= 0) return;
    wire.append(QJsonObject{{"name", label}, {"fieldIndex", index}, {"offset", pos}, {"length", length}});
    pos += length;
  };
  const auto source = [&](int first, int length) {
    if (length <= 0) return;
    const int base = pos;
    if (fields.isEmpty()) { add(length, 2, "指令内容"); return; }
    for (const auto& entry : fields) {
      auto field = entry.toObject();
      const int start = field.value("offset").toInt();
      const int low = qMax(start, first), high = qMin(start + field.value("length").toInt(), first + length);
      if (low >= high) continue;
      field["offset"] = base + low - first;
      field["length"] = high - low;
      wire.append(field);
    }
    pos += length;
  };
  const auto format = standardEnvelope(config);
  if (format == "eb65") {
    add(sizes.first().toInt() - size - 8, -1, "前缀");
    add(4, -2, "报文长度");
    add(2, -3, "类型");
    source(0, size);
    add(2, -4, "外层校验");
  } else if (format == "dms_eb90") {
    add(4, -1, "同步字");
    add(4, -2, "报文长度");
    add(2, -3, "类型");
    add(4, -4, "总帧数");
    add(4, -5, "帧序号");
    add(2, -6, "保留");
    add(8, -1, "总线包头");
    source(0, size);
    add(4, -2, "外层校验");
  } else {
    const int before = format == "zlq_eb90" ? 3 : int(config.value("controlPrefixHex").toString().size() / 2);
    int offset = -before;
    for (const auto& item : sizes) {
      const int end = offset + item.toInt() - 29;
      add(4, -1, "同步字");
      add(4, -2, "报文长度");
      add(4, -3, "保留");
      add(4, -4, "总帧数");
      add(4, -5, "帧序号");
      add(2, -6, "功能号");
      add(2, -1, "接口号");
      add(1, -2, "部件号");
      add(qMin(end, 0) - offset, -3, "数据区前缀");
      const int start = qMax(0, offset);
      source(start, qMin(end, size) - start);
      add(end - qMax(offset, size), -5, "数据区后缀");
      add(4, -6, "外层校验");
      offset = end;
    }
  }
  layout["wire_field_map"] = wire;
  return layout;
}

QJsonObject TcService::previewForTesting(const QJsonObject& p) {
  const ResourceScope scope(p);
  auto& m = model(scope);
  m.interfaceConfigurations = scope.interfaceConfigurations;
  QJsonArray fields;
  const auto prepared = prepareDatagram(p, scope, m, &fields);
  require(prepared.configuration.value("enabled").toBool(), "INTERFACE_DISABLED", "所选接口已停用。");
  require(prepared.configuration == currentTestingInterface(scope, prepared.target, prepared.configuration.value("interfaceId").toString()),
    "INTERFACE_CHANGED", "型号通信配置在固化指令时已改变，请重新预检。");
  QJsonObject dependency;
  if (p.contains("resourceId")) {
    dependency["bin_resource_id"] = p.value("resourceId");
    dependency["bin_sha256"] = prepared.sourceVersion;
  } else if (p.contains("artifactId")) {
    dependency["artifact_id"] = p.value("artifactId");
    dependency["artifact_catalog_id"] = prepared.input.value("artifactId");
    dependency["bin_sha256"] = prepared.sourceVersion;
  } else {
    dependency["protocol_resource_id"] = p.value("protocolResourceId");
    dependency["protocol_sha256"] = prepared.protocolVersion;
  }
  if (!prepared.input.value("binMetadata").toObject().isEmpty())
    dependency["bin_metadata"] = prepared.input.value("binMetadata");
  QJsonObject frozen{{"command_id", prepared.commandId}, {"command_name", prepared.commandName},
    {"target_type", prepared.target}, {"semantics", prepared.semantics},
    {"command_payload_hex", QString::fromLatin1(prepared.payload.toHex().toUpper())},
    {"wire_hex", QString::fromLatin1(prepared.bytes.toHex().toUpper())}, {"datagram_count", prepared.datagramSizes.size()},
    {"payload_sha256", sha(prepared.payload)}, {"wire_sha256", sha(prepared.bytes)},
    {"interface_snapshot", prepared.configuration}, {"parameters", prepared.parameters},
    {"dependency", dependency}};
  if (!prepared.bNumber.isEmpty()) frozen["b_number"] = prepared.bNumber;
  frozen["review_layout"] = reviewLayout(prepared.configuration, int(prepared.payload.size()), prepared.datagramSizes, fields);
  return frozen;
}
QJsonObject TcService::currentTestingInterface(const ResourceScope& scope, const QString& target, const QString& interfaceId) const {
  const auto root = QFileInfo(scope.rootPath).canonicalFilePath();
  require(!root.isEmpty(), "ROOT_REQUIRED", "型号主目录不可访问。");
  const QDir directory(QDir(root).filePath(".vtsuite"));
  const QFileInfo dir(directory.absolutePath()), file(directory.filePath("communications.json"));
  require(!dir.isSymLink() && !dir.isJunction() && !file.isSymLink(), "CONFIGURATION_PATH_INVALID", "型号通信配置路径已重定向。");
  if (!file.exists()) {
    require(interfaceId.isEmpty() && scope.interfaceConfigurations.isEmpty(), "INTERFACE_CHANGED", "型号通信配置文件已移除。");
    QSqlQuery query(events_.database());
    query.prepare("SELECT body FROM tc_state WHERE modelId=? AND key='interfaces'");
    query.addBindValue(scope.modelId);
    require(query.exec(), "STATE_STORE_ERROR", query.lastError().text());
    return endpoint(query.next() ? QJsonDocument::fromJson(query.value(0).toByteArray()).object() : QJsonObject{}, target);
  }
  require(file.isFile() && file.canonicalPath().compare(directory.absolutePath(), Qt::CaseInsensitive) == 0,
    "CONFIGURATION_PATH_INVALID", "型号通信配置必须在型号目录中。");
  const auto bytes = readBounded(file.filePath(), 1024 * 1024);
  const auto configuration = QJsonDocument::fromJson(bytes).object();
  const auto schema = configuration.value("schemaVersion").toInt();
  require(schema >= 1 && schema <= 3 && !configuration.value("revision").toString().isEmpty(),
    "CONFIGURATION_INVALID", "型号通信配置已变为无效内容。");
  // Host resolves split interface/envelope stores and aliases. Trust that
  // projection only while the exact model file from which it was built matches.
  const auto& projected = scope.interfaceConfigurations;
  if (schema > 1 || projected.contains("fileSha256")) {
    require(projected.value("fileSha256") == sha(bytes) && projected.value("revision") == configuration.value("revision"),
      "INTERFACE_CHANGED", "型号通信配置已变化，请重新加载。");
    return endpoint(projected, target, interfaceId);
  }
  return endpoint(configuration, target, interfaceId);
}
// Resolve a registered BIN for a new review. Never change the destination,
 // the payload semantics or an already authorized execution.
QJsonObject TcService::refreshTestingBin(const ResourceScope& scope, QJsonObject command) {
  auto dep = command.value("dependency").toObject();
  const auto id = dep.value("bin_resource_id").toString();
  const auto file = scope.resolveKind(id, "command_library");
  auto& m = model(scope);
  const auto info = bin("tc.bin.metadata.get", {{"resourceId", id}}, scope, m).value("metadata").toObject();
  const auto config = command.value("interface_snapshot").toObject();
  const auto payload = workingBin(scope.modelId, id, file, info, payloadReadLimit(config));
  const auto hash = sha(payload);
  const auto meta = reviewedBinMetadata(info);
  if (hash == dep.value("bin_sha256").toString() && meta == dep.value("bin_metadata").toObject()) return command;
  require(!payload.isEmpty() && !payload.startsWith("VTCBIN01") && !info.contains("vtcUnindexed"),
          "INVALID_BIN_CATALOG", "关联 BIN 无效或为容器，请核对指令库。");
  require(!info.contains("sceneFrame") && !dep.value("bin_metadata").toObject().contains("sceneFrame"),
          "TEST_SCENE_FRAME_CHANGED", "场景分帧已变化，请重新生成整组场景。");
  require(info.value("payloadSemantics") == command.value("semantics") &&
          info.value("targetType") == command.value("target_type"),
          "BIN_METADATA_CHANGED", "关联 BIN 的目标或内容语义已变化，请重新核对细则。");
  const auto frames = wireDatagrams(payload, command.value("semantics").toString(), config, info);
  const int limit = QHostAddress(config.value("host").toString()).protocol() == QAbstractSocket::IPv6Protocol ? 65527 : 65507;
  for (const auto& frame : frames) require(frame.size() <= limit, "DATAGRAM_TOO_LARGE", "更新后的 BIN 超过 UDP 报文上限。");
  const auto wire = frames.join();
  dep["bin_sha256"] = hash;
  dep["bin_metadata"] = meta;
  command["dependency"] = dep;
  command["command_payload_hex"] = QString::fromLatin1(payload.toHex().toUpper());
  command["payload_sha256"] = hash;
  command["wire_hex"] = QString::fromLatin1(wire.toHex().toUpper());
  command["wire_sha256"] = sha(wire);
  command["datagram_count"] = frames.size();
  command["command_id"] = info.value("commandCode").toString(info.value("sourceCommandId").toString());
  command["command_name"] = info.value("commandName").toString(QFileInfo(file).fileName());
  command["review_layout"] = reviewLayout(config, int(payload.size()), frameSizes(frames), {});
  return command;
}

void TcService::checkFrozenForTesting(const ResourceScope& scope, const QJsonObject& frozen, bool checkResources) {
  const auto target = frozen.value("target_type").toString();
  require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "固化指令目标无效。");
  const auto configuration = currentTestingInterface(scope, target, frozen.value("interface_snapshot").toObject().value("interfaceId").toString());
  require(configuration == frozen.value("interface_snapshot").toObject(), "INTERFACE_CHANGED", "接口配置与已审核发布版本不一致。");
  require(configuration.value("enabled").toBool(), "INTERFACE_DISABLED", "已审核接口当前不可发送。");
  if (!checkResources) return;
  const auto dep = frozen.value("dependency").toObject();
  const auto protocol = dep.value("protocol_resource_id").toString();
  const auto binId = dep.value("bin_resource_id").toString();
  const auto artifactId = dep.value("artifact_id").toString();
  const auto firmware = dep.value("firmware_resource_id").toString();
  auto& m = model(scope);
  if (!protocol.isEmpty()) require(fileVersion(scope.resolveKind(protocol, "tc_protocol")) == dep.value("protocol_sha256").toString(), "PROTOCOL_CHANGED", "已审核的遥控协议已改变。");
  if (!protocol.isEmpty() && (usesControlEnvelope(configuration) || dep.contains("bin_metadata"))) {
    const auto& doc = document(m, scope, protocol);
    const auto cmd = frozen.value("command_id").toString();
    const vtc::CommandDefinition* definition = nullptr;
    for (const auto& item : doc.commands) if (item.commandId == cmd) { definition = &item; break; }
    require(definition && controlMetadata(definition, frozen.value("payload_sha256").toString()) == dep.value("bin_metadata").toObject(),
            "PROTOCOL_CHANGED", "已审核指令的主控绑定已变化。");
  }
  if (!firmware.isEmpty()) require(fileVersion(scope.resolve(firmware), 512LL * 1024 * 1024) == dep.value("firmware_sha256").toString(), "FIRMWARE_CHANGED", "已审核的固件已改变。");
  if (!binId.isEmpty()) {
    const auto binFile = scope.resolveKind(binId, "command_library");

    const auto metadata = bin("tc.bin.metadata.get", {{"resourceId", binId}, {"targetType",target}}, scope, m).value("metadata").toObject();
    const auto actual = metadata.contains("editRevision") ? sha(workingBin(scope.modelId, binId, binFile, metadata, payloadReadLimit(configuration)))
        : fileVersion(binFile, payloadReadLimit(configuration));
    require(actual == dep.value("bin_sha256").toString(), "RESOURCE_CHANGED", "已审核的 BIN 已改变。");
    require(((!dep.contains("bin_metadata") && !metadata.contains("vtcNode") && !metadata.contains("editRevision")) || reviewedBinMetadata(metadata) == dep.value("bin_metadata").toObject())
        && metadata.value("targetType") == target && metadata.value("payloadSemantics") == frozen.value("semantics"),
      "BIN_METADATA_CHANGED", "已审核 BIN 的目标或内容语义已改变。");
  }
  if (!artifactId.isEmpty()) {
    const auto* artifact = m.catalog.findBinaryByResourceId(artifactId);
    require(artifact && artifact->targetType == target && vtc::effectiveBinaryPayloadSemantics(*artifact) == frozen.value("semantics").toString(),
      "BIN_METADATA_CHANGED", "已审核产物的目标或内容语义已改变。");
    require(controlMetadata(artifact, dep.value("bin_sha256").toString()) == dep.value("bin_metadata").toObject(),
            "BIN_METADATA_CHANGED", "已审核产物的主控绑定已变化。");
    vtc::ArtifactService reader(&m.catalog, m.catalogPath);
    QJsonObject metadata; QByteArray bytes; QString error;
    require(reader.read(dep.value("artifact_catalog_id").toString(), &metadata, &bytes, &error, false) && sha(bytes) == dep.value("bin_sha256").toString(),
      "RESOURCE_CHANGED", error.isEmpty() ? QStringLiteral("已审核的指令产物已改变。") : error);
  }
  require(!protocol.isEmpty() || !binId.isEmpty() || !artifactId.isEmpty(), "PUBLICATION_INVALID", "固化指令缺少来源指纹。");
}
QJsonObject TcService::sendFrozenForTesting(const ResourceScope& scope, const QJsonObject& frozen,
                                            const QString& runId, const QString& stepId, const QJsonObject& recordingContext,
                                            DispatchStop* stop) {
  requireCommunication();
  checkFrozenForTesting(scope, frozen, true);
  const auto byteText = frozen.value("wire_hex").toString().toLatin1();
  const auto payloadText = frozen.value("command_payload_hex").toString().toLatin1();
  const auto bytes = QByteArray::fromHex(byteText);
  const auto payload = QByteArray::fromHex(payloadText);
  require(!bytes.isEmpty() && bytes.toHex() == byteText.toLower() && !payload.isEmpty() && payload.toHex() == payloadText.toLower()
    && sha(bytes) == frozen.value("wire_sha256").toString() && sha(payload) == frozen.value("payload_sha256").toString(),
    "PUBLICATION_INVALID", "固化指令字节校验失败。");
  const auto physicalId = frozen.value("physical_step_id").toString();
  require(!physicalId.isEmpty(), "PUBLICATION_INVALID", "固化指令缺少物理步骤标识。");
  const auto target = frozen.value("target_type").toString();
  const auto config = currentTestingInterface(scope, target, frozen.value("interface_snapshot").toObject().value("interfaceId").toString());
  require(config == frozen.value("interface_snapshot").toObject(), "INTERFACE_CHANGED", "接口配置在发送前已改变。");
  const auto frames = wireDatagrams(payload, frozen.value("semantics").toString(), config,
                                    frozen.value("dependency").toObject().value("bin_metadata").toObject());
  require(bytes == frames.join(),
    "PUBLICATION_INVALID", "已固化线路报文与指令内容和接口封装不一致。");
  const auto destination = QHostAddress(config.value("host").toString());
  const int limit = destination.protocol() == QAbstractSocket::IPv6Protocol ? 65527 : 65507;
  for (const auto& frame : frames) require(frame.size() <= limit, "DATAGRAM_TOO_LARGE", "固化报文超过 UDP 协议上限。");
  const auto requestId = QStringLiteral("test-") + sha((runId + '/' + stepId + '/' + physicalId).toUtf8());
  QJsonObject details{{"requestId", requestId}, {"runId", runId}, {"stepId", stepId}, {"target", config},
    {"targetType", target}, {"payloadHash", frozen.value("wire_sha256")}, {"commandId", frozen.value("command_id")},
    {"commandName", frozen.value("command_name")},
    {"hex", frozen.value("wire_hex")}, {"commandHex", frozen.value("command_payload_hex")}, {"deviceResult", "UNKNOWN"}};
  const auto metadata = frozen.value("dependency").toObject().value("bin_metadata").toObject();
  if (!metadata.value("vtcNode").toString().isEmpty()) details["vtcNode"] = true;
  const auto layout = frozen.value("review_layout").toObject();
  details["review_layout"] = layout.isEmpty()
    ? reviewLayout(config, int(payload.size()), frameSizes(frames), {}) : layout;
  details["datagramCount"] = frames.size();
  details["datagramSizes"] = frameSizes(frames);
  details["semantics"] = frozen.value("semantics");
  if (frozen.contains("b_number")) details["bNumber"] = frozen.value("b_number");
  if (usesControlEnvelope(config))
    details["vtcControl"] = effectiveControl(metadata, config);
  QSqlQuery journal(events_.database());
  journal.prepare("INSERT INTO send_requests(requestId,modelId,state,body) VALUES(?,?,'LOCAL_SENDING',?)");
  journal.addBindValue(requestId); journal.addBindValue(scope.modelId); journal.addBindValue(compact(details));
  RequestGuard::checkpoint();
  require(!stop || stop->beginTransfer(), "OPERATOR_STOPPED", "已在提交发送前停止。");
  // Keep the stop request latched for the runner, including journal and writer errors.
  const auto finishTransfer = qScopeGuard([stop] { if (stop) stop->endTransfer(); });
  require(journal.exec() && journal.numRowsAffected() == 1, "DISPATCH_JOURNAL_ERROR", "发送记录已存在或无法持久化。请检查设备状态后人工复核，避免重复发送。");
  const auto state = dispatchJournaled(events_, scope, requestId, details, datagramWriter_, frames, bytes.size(),
    [&](bool sent) {
      auto eventDetails = details;
      if (!recordingContext.isEmpty()) eventDetails["recordingContext"] = recordingContext;
      event(scope, sent ? "tc.send.udpWritten" : "tc.send.failed", details.value("state").toString(),
        sent ? QStringLiteral("测试步骤已写入本机 UDP，等待遥测判读。") : QStringLiteral("测试步骤 UDP 写入失败。"), eventDetails);
    }, recordingContext);
  if (state == "STATE_UNCERTAIN")
    throw RuntimeError(state, details.value("error").toString(),
      {{"requestId", requestId}, {"runId", runId}, {"stepId", stepId}, {"deviceResult", "UNKNOWN"},
       {"causeCode", details.value("causeCode")}, {"journalPending", details.value("journalPending").toBool()}});
  const auto error = details.value("error").toString();
  require(state == "LOCAL_UDP_WRITTEN", "LOCAL_SEND_FAILED", error.isEmpty() ? QStringLiteral("UDP 写入失败。") : error);
  // Layouts belong to the event snapshot, not every runner status poll.
  details.remove("review_layout");
  return details;
}
}
