#include "TcService.h"
#include "TcCommandControl.h"
#include "RequestGuard.h"
#include "RuntimeError.h"
#include "RpcPageBudget.h"
#include <QCryptographicHash>
#include <QFileInfo>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QSqlError>
#include <QSqlQuery>
#include <QUuid>

namespace vtsuite {
namespace {
constexpr int maxBytes = 65535;
const auto prefix = QByteArray::fromHex("001101");
QString digest(const QByteArray& bytes) {
  return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}
bool workbook(const QJsonObject& meta) {
  static const QRegularExpression pattern("^SW_XLSX_MENU_[0-9]+$");
  return meta.contains("vtcNode") && pattern.match(meta.value("sourceCommandId").toString()).hasMatch();
}
QString revisionFor(QJsonObject meta, const QString& hash) {
  meta.remove("lastVerifiedAt");
  meta.remove("lastVerifiedHash");
  return digest(QJsonDocument(meta).toJson(QJsonDocument::Compact) + hash.toLatin1());
}
}

// Imported catalogs and generated artifacts are immutable. Only workset lookups
// use the edited bytes. The original must still resolve and match at every use.
QByteArray TcService::workingBin(const QString& modelId, const QString& rid, const QString& file,
                                 const QJsonObject& meta, qint64 limit) const {
  if (!meta.contains("editRevision")) return readBounded(file, limit);
  require(!meta.contains("editConflict") && meta.value("editBaseHash") == fileVersion(file, maxBytes),
          "RESOURCE_CHANGED", "原始指令或索引已变化，请重新导入后核对。");
  const auto record = getState(modelId, "bin-edit:" + rid);
  const auto data = QByteArray::fromBase64(record.value("data").toString().toLatin1(), QByteArray::AbortOnBase64DecodingErrors);
  require(!data.isEmpty() && data.size() == meta.value("editedSize").toInt() &&
          record.value("revision") == meta.value("editRevision") && digest(data) == meta.value("catalogHash"),
          "RESOURCE_CHANGED", "指令编辑版本校验失败，请重新加载。");
  require(data.size() <= limit, "DATAGRAM_TOO_LARGE", "编辑后的指令超过读取或报文上限。");
  return data;
}

QJsonObject TcService::editBin(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  require(scope.actor.value("kind") == "ui", "MODEL_SCOPE_DENIED", "请在当前型号的指令库中编辑。");
  const auto rid = scope.stableCommandId(p.value("resourceId").toString());
  auto db = events_.database();
  if (method == "tc.bin.edit.changes") {
    const auto folder = scope.resolveKind(rid, "command_library", true);
    require(QFileInfo(folder).isDir(), "DIRECTORY_REQUIRED", "请选择指令库批次。");
    const auto [source, relative] = ResourceScope::decode(rid);
    const auto dir = relative.isEmpty() ? QString() : relative + '/';
    const bool workbookOnly = QFileInfo::exists(folder + "/.vtc-b-workbook.json");
    const auto offset = p.value("offset").toInt(0);
    require(offset >= 0, "INVALID_ARGUMENT", "无效的编辑记录偏移。");
    const auto rev = getState(m.id, "bin-edit-version").value("revision").toString("initial");
    QSqlQuery q(db);
    q.prepare("SELECT key FROM tc_state WHERE modelId=? AND key GLOB 'bin-edit:*' ORDER BY key");
    q.addBindValue(m.id);
    require(q.exec(), "STATE_STORE_ERROR", q.lastError().text());
    QJsonArray edits;
    RpcPageBudget budget({}, 400 * 1024);
    int n = 0;
    bool more = false;
    while (q.next()) {
      RequestGuard::checkpoint();
      const auto id = q.value(0).toString().mid(9);
      if (ResourceScope::decode(id).first != source) continue;
      const auto path = ResourceScope::decode(scope.physicalCommandId(id)).second;
      if (!path.startsWith(dir) || (workbookOnly && path.mid(dir.size()).contains('/'))) continue;
      const auto meta = getState(m.id, "bin-meta:" + id);
      if (!meta.contains("editRevision") || !workbook(meta) || n++ < offset) continue;
      const auto bytes = workingBin(m.id, id, scope.resolveKind(id,"command_library"), meta, maxBytes);
      require(bytes.startsWith(prefix) && bytes.size() > 3, "INVALID_B_COMMAND", "B 令内容无效。");
      if (!budget.append(edits, {{"relativePath",path.mid(dir.size())},{"originalHash",meta.value("editBaseHash")},
          {"name",meta.value("commandName")},{"node",meta.value("vtcNode")},
          {"hex",QString::fromLatin1(bytes.mid(3).toHex().toUpper())}})) { more = true; break; }
    }
    return {{"status","OK"},{"revision",rev},{"items",edits},
            {"nextOffset",more ? QJsonValue(offset + edits.size()) : QJsonValue(QJsonValue::Null)}};
  }
  const bool save = method == "tc.bin.edit.save";
  const bool preview = method == "tc.bin.edit.preview";
  require(save || preview || method == "tc.bin.edit.open", "METHOD_NOT_FOUND", "未知的指令编辑操作。");
  const auto file = scope.resolveKind(rid, "command_library");
  require(file.endsWith(".bin",Qt::CaseInsensitive), "BIN_EXTENSION_REQUIRED", "只能修改 BIN 指令。");
  const auto described = bin("tc.bin.metadata.get", {{"resourceId",rid}}, scope, m);
  require(described.value("state") == "OPENED", "RESOURCE_CHANGED", "该指令不在当前工作集。");
  auto meta = described.value("metadata").toObject();
  require(!meta.contains("vtcUnindexed") && (!meta.contains("vtcNode") || meta.contains("vtcControl")) &&
          !meta.contains("sceneFrame"), "INVALID_BIN_CATALOG", "未绑定的主控源包或关联场景分帧不能单独修改。");
  const auto current = workingBin(m.id, rid, file, meta, maxBytes);
  require(!current.isEmpty() && !current.startsWith("VTCBIN01"), "INVALID_BIN_CATALOG", "仅可编辑单条物理指令。");
  const auto hash = digest(current);
  require(!meta.contains("catalogHash") || meta.value("catalogHash") == hash, "RESOURCE_CHANGED", "当前指令与索引不一致。");
  const auto revision = revisionFor(meta,hash);
  const bool isB = workbook(meta);
  require(!isB || (current.startsWith(prefix) && current.size() > 3 &&
          meta.value("vtcControl").toObject().value("unit_id").toInt(-1) == 0),
          "INVALID_B_COMMAND", "源包不能无损还原为 B 令原码。");
  const auto target = meta.value("targetType").toString();
  const auto node = meta.value("vtcNode").toString();
  if (!save && !preview) {
    const auto payload = isB ? current.mid(3) : current;
    QJsonObject response{{"status","OK"},{"resourceId",rid},{"revision",revision},{"isB",isB},
      {"name",meta.value("commandName").toString(QFileInfo(file).fileName())},
      {"hex",QString::fromLatin1(payload.toHex().toUpper())},{"node",node},
      {"defaultInterfaceId",meta.value("defaultInterfaceId").toString()},
      {"category",meta.value("category").toString()},{"file",described.value("file")},
      {"sourceCommandId",meta.value("sourceCommandId")},{"payloadHash",hash},{"editableMetadata",!meta.contains("vtcNode")},
      {"targetType",target},{"payloadSemantics",meta.value("payloadSemantics")},
      {"commandCode",meta.value("commandCode").toString(meta.value("sourceCommandId").toString())}};
    if (described.value("managedArtifact").toBool()) response["managedArtifact"] = true;
    if (meta.contains("vtcControl")) response["vtcControl"] = controlNumbers(meta.value("vtcControl").toObject());
    if (meta.contains("vtcControlOverride")) response["vtcControlOverride"] = meta.value("vtcControlOverride");
    return response;
  }
  require(p.value("revision") == revision, "RESOURCE_CHANGED", "指令已被修改，请重新打开后再编辑。");
  const auto name = p.value("name").toString().trimmed();
  require(!name.isEmpty() && name.size() <= 160 && !name.contains(QRegularExpression("[\\x00-\\x1f\\x7f]")),
          "INVALID_BIN_CATALOG","名称应为 1 至 160 个字符，不允许控制字符。");
  auto hex = p.value("hex").toString().remove(QRegularExpression("\\s"));
  require(!hex.isEmpty() && !(hex.size()%2) && hex.size() <= 2*(isB ? 16383 : maxBytes) &&
          !hex.contains(QRegularExpression("[^0-9a-fA-F]")), "INVALID_HEX", "码字必须是有效的完整十六进制字节。");
  auto bytes = QByteArray::fromHex(hex.toLatin1());
  if (isB) bytes.prepend(prefix);
  require(!bytes.startsWith("VTCBIN01"), "INVALID_BIN_CATALOG", "不能将单条指令改为 BIN 容器。");
  if (meta.contains("vtcControl") && !meta.contains("editRevision")) {
    meta["editBinding"] = meta.value("vtcControl");
    meta["editBaseName"] = meta.value("commandName");
  }
  const auto nextNode = p.value("node").toString(node);
  if (nextNode != node) {
    require(isB && QStringList{"VXWORK","VXWORKB","VXWORKBB","VXWORKC"}.contains(nextNode),
            "INVALID_TARGET_TYPE", "无效的 B 令发送方向。");
    auto control = meta.value("vtcControl").toObject();
    control["node"] = nextNode;
    meta["vtcControl"] = control;
    meta["vtcNode"] = nextNode;
  }
  // Choosing an interface/envelope or changing only metadata does not
  // rewrite the bytes or create a spreadsheet content change.
  const bool metadataOnly = !meta.contains("editRevision") &&
      name == meta.value("commandName").toString(QFileInfo(file).fileName()) && bytes == current && node == nextNode;
  patchEditedBinMetadata(meta, p, rid, file, scope, hash);
  require(!described.value("managedArtifact").toBool() ||
          (meta.value("targetType") == target && meta.value("payloadSemantics") ==
           described.value("metadata").toObject().value("payloadSemantics")),
          "INVALID_BIN_CATALOG", "受管生成文件的类别和内容类型由生成结果确定。");
  assignCommandControl(meta, p);
  require(!meta.contains("vtcControl") || meta.value("payloadSemantics") == "command_payload", "INVALID_CONTROL_BINDING",
          "请先取消主控封装参数，再修改内容语义。");
  require(p.value("defaultInterfaceId").isString(), "INVALID_ARGUMENT", "缺少默认接口设置。");
  const auto route = p.value("defaultInterfaceId").toString();
  if (!metadataOnly) meta["commandName"] = name;
  meta["catalogHash"] = digest(bytes);
  meta.remove("lastVerifiedHash");
  meta.remove("lastVerifiedAt");
  if (preview) {
    require(!route.isEmpty(), "INVALID_ARGUMENT", "请选择需要预览的接口。");
    const auto frames = validateEditInterface(m.id, meta, bytes, route, p.value("interfaceRevision").toString());
    QJsonArray sizes;
    QByteArray wire;
    for (const auto& frame : frames) { sizes.append(int(frame.size())); wire.append(frame); }
    return {{"status","OK"},{"resourceId",rid},{"hex",QString::fromLatin1(wire.toHex().toUpper())},
            {"datagramSizes",sizes}};
  }
  if (route.isEmpty()) meta.remove("defaultInterfaceId");
  else {
    validateEditInterface(m.id, meta, bytes, route, p.value("interfaceRevision").toString());
    meta["defaultInterfaceId"] = route;
  }
  if (!meta.contains("editBaseHash")) meta["editBaseHash"] = hash;
  const auto next = QUuid::createUuid().toString(QUuid::WithoutBraces);
  if (metadataOnly) meta["controlRevision"] = next;
  else {
    meta.remove("controlRevision");
    meta["editedSize"] = bytes.size();
    meta["editRevision"] = next;
  }
  RequestGuard::checkpoint();
  require(db.transaction(), "STATE_STORE_ERROR", "无法开始保存指令。");
  try {
    const auto latest = bin("tc.bin.metadata.get", {{"resourceId",rid}}, scope, m);
    require(latest.value("state") == "OPENED" &&
            revisionFor(latest.value("metadata").toObject(),hash) == revision &&
            fileVersion(file,maxBytes) == meta.value("editBaseHash"),
            "RESOURCE_CHANGED", "原始指令或工作集已变化，请重新打开。");
    if (!metadataOnly) putState(m.id, "bin-edit:" + rid, {{"revision",next},{"data",QString::fromLatin1(bytes.toBase64())}});
    putState(m.id, "bin-meta:" + rid, meta);
    putState(m.id, "bin-edit-version", {{"revision",next}});
    require(db.commit(), "STATE_STORE_ERROR", "无法提交指令修改。");
  } catch (...) { db.rollback(); throw; }
  return {{"status","OK"},{"resourceId",rid},{"revision",next}};
}
}
