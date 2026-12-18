#include "TcService.h"
#include "RequestGuard.h"
#include "RpcPageBudget.h"
#include "RuntimeError.h"
#include "core/ProtocolTemplates.h"

#include <QCryptographicHash>
#include <QDate>
#include <QDir>
#include <QFileInfo>
#include <QRegularExpression>
#include <QSet>
#include <QSqlError>
#include <QSqlQuery>
#include <QTemporaryFile>
#include <algorithm>
#include <cmath>

namespace vtsuite {
namespace {
using namespace vtc::protocol_templates;

QString sha(const QByteArray& bytes) {
  return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}

// The source must be an actual registered VX scene. Never accept a client-
// supplied definition, target, framing prefix, control binding or field layout.
struct SceneTemplate {
  vtc::CommandDefinition unit;
  QString signature;
};

SceneTemplate loadTemplate(const vtc::CommandDefinition& source) {
  Scene scene;
  require(source.enabled && !source.binaryPassthrough
          && source.generatorType == "normal" && identifyScene(vtc::CommandCatalog::toJson(source), scene),
          "INVALID_SCENE_TEMPLATE", "请选择已保存的兼容动力学场景协议。");
  auto unit = source;
  const auto first = std::find_if(unit.fields.cbegin(), unit.fields.cend(),
                                 [](const auto& field) { return field.inputMode != "fixed"; });
  unit.fields = unit.fields.mid(first - unit.fields.cbegin(), sceneFields);
  auto binding = source.metadata.value("sunwise_control").toObject();
  binding["unit_id"] = 1;
  unit.metadata["sunwise_control"] = binding;
  // The preset changes the editor, not the 276-byte scene layout. Keep
  // existing snapshot signatures for the exact legacy-compatible layout.
  auto signatureUnit = unit;
  signatureUnit.targetType = "standard"; // Preserve existing signatures across legacy source tags.
  if (signatureUnit.packetFormat == "custom") {
    signatureUnit.packetFormat = "sunwise_control";
    signatureUnit.checksumBytes = 4;
    signatureUnit.commandTemplateId.clear();
    signatureUnit.commandTemplateName.clear();
    signatureUnit.metadata.remove("scene_template");
  }
  auto format = vtc::CommandCatalog::toJson(signatureUnit);
  takeKeys(format, {"command_id", "category", "name", "description", "parameters"});
  auto meta = format.take("metadata").toObject();
  takeKeys(meta, {"sunwise_source", "sunwise_aliases", "default_interface_id"});
  const QJsonArray identity{format, meta, scene.layout, scene.profile};
  return {unit, sha(QJsonDocument(identity).toJson(QJsonDocument::Compact))};
}

QByteArray encodeUnit(const SceneTemplate& schema, const QJsonArray& values) {
  require(values.size() == sceneFields, "INVALID_ARGUMENT", "每个有效场景需要 38 个参数。");
  QJsonObject parameters;
  for (int i = 0; i < sceneFields; ++i) {
    const auto& field = schema.unit.fields.at(i);
    const auto value = values.at(i).toString().trimmed();
    bool ok = false;
    if (i < 7) {
      const int number = value.toInt(&ok);
      const auto choices = vtc::resolvedInputOptions(field);
      if (ok && !choices.isEmpty()) {
        ok = std::any_of(choices.cbegin(), choices.cend(), [number](const QJsonValue& option) {
          bool valid = false;
          const auto code = option.toObject().value("value").toVariant().toString().toInt(&valid);
          return valid && code == number;
        });
      }
    } else {
      const double number = value.toDouble(&ok);
      ok = ok && std::isfinite(number);
    }
    require(ok && value.size() <= 128, "INVALID_SCENE_VALUE", QStringLiteral("场景参数无效：%1").arg(field.name));
    parameters.insert(field.name, value);
  }
  const auto result = vtc::CommandEncoder().preview(schema.unit, parameters, {});
  require(result.ok, result.errorCode, result.errorMessage);
  require(result.encoded.size() == sceneBytes, "INVALID_SCENE_TEMPLATE", "场景编码长度与模板不一致。");
  return result.encoded;
}

// Whole reserved slots keep their positions. An explicit total can add a
// separate, non-slot-aligned zero tail. It never changes the unit number.
QByteArray encodeComposition(const SceneTemplate& schema, const QJsonObject& request, QJsonObject& control) {
  const auto sequence = request.value("slots").toArray();
  require(!sequence.isEmpty() && sequence.size() <= maxSlots, "INVALID_ARGUMENT", "组合位置数量应为 1–237。");
  const int minimum = int(sequence.size()) * sceneBytes;
  const int length = request.contains("totalLength") ? request.value("totalLength").toInt(-1) : minimum;
  const int unit = request.contains("unitId") ? request.value("unitId").toInt(-1) : int(sequence.size());
  require(length >= minimum && length <= 65535, "INVALID_ARGUMENT",
          QStringLiteral("总长度应为 %1–65535 字节，不能截断场景或预留位置。").arg(minimum));
  require(unit >= 0 && unit <= 255, "INVALID_ARGUMENT", "部件号应为 0–255 的整数。");
  QByteArray payload;
  payload.reserve(length);
  bool populated = false;
  for (const auto& item : sequence) {
    RequestGuard::checkpoint();
    if (item.isNull()) payload.append(QByteArray(sceneBytes, char(0)));
    else {
      payload.append(encodeUnit(schema, item.toArray()));
      populated = true;
    }
  }
  require(populated, "INVALID_ARGUMENT", "请至少保留一个有效场景。");
  payload.append(QByteArray(length - minimum, char(0)));
  control["unit_id"] = unit;
  return payload;
}

QString outputSource(const ResourceScope& scope) {
  const auto commands = QDir(QFileInfo(scope.rootPath).canonicalFilePath()).filePath("指令");
  require(!scope.rootPath.isEmpty() && !QFileInfo(scope.rootPath).canonicalFilePath().isEmpty()
          && !QFileInfo(scope.rootPath).isSymLink() && !QFileInfo(scope.rootPath).isJunction(),
          "ROOT_REQUIRED", "请先登记当前型号的主目录。");
  for (const auto& value : scope.sources) {
    const auto source = value.toObject();
    if (source.value("type") != "directory" || source.value("resourceKind") != "command_library"
        || QFileInfo(source.value("absolutePath").toString()) != QFileInfo(commands)) continue;
    const auto sid = source.value("id").toString();
    scope.resolveKind(ResourceScope::id(sid, {}), "command_library", true);
    return sid;
  }
  throw RuntimeError("RESOURCE_NOT_REGISTERED", "请在型号库登记当前型号的指令目录。");
}

QString outputName(QString stem) {
  stem = stem.trimmed();
  if (stem.endsWith(".bin", Qt::CaseInsensitive)) stem.chop(4);
  static const QRegularExpression invalid(R"re([\\/:*?"<>|\x00-\x1f]|[. ]$|^(?:con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$))re",
                                          QRegularExpression::CaseInsensitiveOption);
  require(!stem.isEmpty() && stem.size() <= 120 && !invalid.match(stem).hasMatch(),
          "INVALID_ARGUMENT", "请输入有效的指令名称，最多 120 个字符。");
  return stem + ".bin";
}
}

QJsonObject TcService::singleSceneSnapshot(const ProtocolDocument& doc, const QString& commandId,
                                            const QJsonObject& parameters, const QString& digest) {
  const auto it = std::find_if(doc.commands.cbegin(), doc.commands.cend(),
                               [&](const auto& c) { return c.commandId == commandId; });
  if (it == doc.commands.cend() || it->fields.size() != sceneFields || parameters.size() != sceneFields) return {};
  QJsonArray values;
  for (const auto& field : it->fields) {
    const auto raw = parameters.value(field.name);
    if (!raw.isString() && !raw.isDouble()) return {};
    values.append(raw.isString() ? raw.toString() : QString::number(raw.toDouble(), 'g', 17));
  }
  try {
    const auto schema = loadTemplate(*it);
    if (sha(encodeUnit(schema, values)) != digest) return {};
    return {{"signature", schema.signature}, {"slots", QJsonArray{values}}, {"sha256", digest},
            {"protocolResourceId", doc.resourceId}, {"version", doc.version}, {"commandId", commandId}};
  } catch (const RuntimeError&) {
    // This is optional metadata for an already generated standard command.
    RequestGuard::checkpoint();
    return {};
  }
}

QJsonObject TcService::composition(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  const bool list = method == "tc.composition.list";
  const bool save = method == "tc.composition.save";
  require(list || save || method == "tc.composition.preview", "METHOD_NOT_FOUND", "未知的场景组合操作。");
  const auto& doc = document(m, scope, p.value("protocolResourceId").toString());
  require((list && !p.contains("expectedVersion")) || p.value("expectedVersion") == doc.version,
          "VERSION_CONFLICT", "协议定义已改变，请重新打开协议并检查场景参数。");
  const auto id = p.value("commandId").toString();
  const auto found = std::find_if(doc.commands.cbegin(), doc.commands.cend(), [&](const auto& c) { return c.commandId == id; });
  require(found != doc.commands.cend(), "COMMAND_NOT_FOUND", "找不到来源场景协议。");
  const auto schema = loadTemplate(*found);
  auto control = schema.unit.metadata.value("sunwise_control").toObject();

  if (list) {
    const bool compositions = p.value("compositions").toBool();
    const auto offset = p.value("offset").toInt(0), limit = p.value("limit").toInt(100);
    require(offset >= 0 && limit > 0 && limit <= 100, "INVALID_ARGUMENT", "无效的快照分页参数。");
    QSqlQuery q(events_.database());
    q.prepare("SELECT key,body FROM tc_state WHERE modelId=? AND key GLOB 'scene-snapshot:*' ORDER BY key");
    q.addBindValue(m.id);
    require(q.exec(), "STATE_STORE_ERROR", q.lastError().text());
    int count = 0;
    QJsonArray items;
    RpcPageBudget budget({});
    bool more = false;
    QSet<QString> indexed;
    auto append = [&](const QString& rid, const QJsonObject& row) {
      const auto sequence = row.value("slots").toArray();
      if (row.value("signature") != schema.signature) return;
      if (compositions) {
        // Legacy multi-slot saves predate the explicit composition marker.
        if (!row.value("composition").toBool() && sequence.size() <= 1) return;
      } else if (sequence.size() != 1 || !sequence.first().isArray()
                 || row.value("totalLength").toInt(sceneBytes) != sceneBytes
                 || row.value("unitId").toInt(1) != 1) return;
      const auto meta = getState(m.id, "bin-meta:" + rid);
      if (meta.value("catalogHash") != row.value("sha256") || meta.contains("vtcControlOverride")
          || meta.value("sourceCommandId") != row.value("commandId")) return;
      try {
        const auto file = scope.resolveKind(rid, "command_library");
        const auto bytes = workingBin(m.id, rid, file, meta, compositions ? 65535 : sceneBytes);
        auto expectedControl = control;
        if (sha(bytes) != row.value("sha256") || encodeComposition(schema, row, expectedControl) != bytes
            || meta.value("vtcControl") != expectedControl) return;
      } catch (const RuntimeError& error) {
        // Deleted, reclassified and externally changed files are no longer choices.
        RequestGuard::checkpoint();
        if (error.code == "STATE_STORE_ERROR") throw;
        return;
      }
      if (count++ < offset) return;
      QJsonObject option{{"resourceId", rid}, {"name", meta.value("commandName")}};
      if (compositions) {
        for (auto key : {"slots", "slotNames", "totalLength", "unitId"})
          if (row.contains(key)) option[key] = row.value(key);
      } else option["values"] = sequence.first();
      if (items.size() == limit || !budget.append(items, option)) more = true;
    };
    while (!more && q.next()) {
      RequestGuard::checkpoint();
      const auto rid = q.value(0).toString().mid(QStringLiteral("scene-snapshot:").size());
      indexed.insert(rid);
      append(rid, QJsonDocument::fromJson(q.value(1).toByteArray()).object());
    }
    // Pre-composer generated artifacts may contain original parameters even
    // when no dedicated snapshot exists. A bare exported BIN is never decoded
    // into an inferred configuration. Require the exact registered source and
    // revision, then re-encode and compare its bytes, signature and binding.
    if (!compositions && !more && !scope.rootPath.isEmpty()) {
      const auto& context = m.catalog.binaryContext();
      const auto artifacts = m.catalog.generatedArtifacts();
      for (const auto& a : artifacts) {
        RequestGuard::checkpoint();
        if (a.resourceSize != sceneBytes || a.metadata.value("model_id") != m.id
            || a.metadata.value("resource_path_base") != "model_commands"
            || a.metadata.value("protocol_resource_id") != doc.resourceId
            || a.metadata.value("protocol_version") != doc.version || a.sourceProtocolVersion != doc.version
            || a.metadata.value("sunwise_control") != control) continue;
        const auto path = context.resolveReadPath(a.resourcePath, a.metadata);
        if (path.isEmpty()) continue;
        const auto relative = context.relativeToModelCommands(path);
        if (relative.isEmpty()) continue;
        const auto rid = ResourceScope::id(outputSource(scope), relative);
        if (indexed.contains(rid)) continue;
        indexed.insert(rid);
        append(rid, singleSceneSnapshot(doc, a.sourceProtocolId, a.metadata.value("parameters").toObject(), a.resourceSha256));
        if (more) break;
      }
    }
    return {{"status", "OK"}, {"items", items}, {"nextOffset", more ? QJsonValue(offset + items.size()) : QJsonValue::Null}};
  }

  const auto payload = encodeComposition(schema, p, control);
  const auto digest = sha(payload);
  if (!save) {
    return {{"status", "OK"}, {"totalBytes", payload.size()}, {"hex", vtc::CommandEncoder::hex(payload)},
            {"payloadHash", digest}, {"vtcControl", control}, {"protocolVersion", doc.version}, {"sent", false}};
  }
  require(p.value("expectedHash") == digest &&
          ((!p.contains("unitId") && !p.contains("expectedUnitId")) ||
           p.value("expectedUnitId") == control.value("unit_id")),
          "PREVIEW_CHANGED", "组合内容或部件号已变化，请重新预览后保存。");
  const auto sequence = p.value("slots").toArray();
  if (p.contains("slotNames")) {
    const auto names = p.value("slotNames").toArray();
    require(names.size() == sequence.size(), "INVALID_ARGUMENT", "场景名称数量与位置数量不符。");
    for (const auto& name : names)
      require(name.isString() && name.toString().size() <= 160, "INVALID_ARGUMENT", "场景名称最多 160 个字符。");
  }
  const auto filename = outputName(p.value("name").toString());
  const auto sid = outputSource(scope);
  QString relative;
  for (const auto& part : {QStringLiteral("独立指令"), QDate::currentDate().toString(Qt::ISODate)}) {
    relative += part;
    const auto path = scope.destination(sid, relative);
    require(QDir().mkdir(path) || QFileInfo(path).isDir(), "BIN_SAVE_FAILED", "无法创建独立指令目录。");
    scope.resolveKind(ResourceScope::id(sid, relative), "command_library", true);
    relative += '/';
  }
  relative += filename;
  const auto rid = ResourceScope::id(sid, relative);
  const auto path = scope.destination(sid, relative);
  require(!QFileInfo::exists(path) && !QFileInfo(path).isSymLink(), "RESOURCE_EXISTS", "同名 BIN 已存在，请修改名称。");
  QJsonObject meta{{"commandName", filename.chopped(4)}, {"commandCode", id}, {"sourceCommandId", id},
                   {"category", found->category}, {"targetType", "standard"}, {"payloadSemantics", "command_payload"},
                   {"catalogHash", digest}, {"vtcControl", control}, {"vtcNode", control.value("node")}};
  const auto defaultId = found->metadata.value("default_interface_id").toString().trimmed();
  if (!defaultId.isEmpty()) meta["defaultInterfaceId"] = defaultId;
  QTemporaryFile stage(QFileInfo(path).dir().filePath(".scene-XXXXXX.tmp"));
  require(stage.open() && stage.write(payload) == payload.size() && stage.flush(), "BIN_SAVE_FAILED", "无法暂存组合 BIN。");
  stage.close();
  auto db = events_.database();
  RequestGuard::checkpoint();
  require(db.transaction(), "STATE_STORE_ERROR", "无法开始场景登记。");
  try {
    putState(m.id, "bin-meta:" + rid, meta);
    QJsonObject snapshot{{"signature", schema.signature}, {"slots", sequence}, {"composition", true},
                         {"sha256", digest}, {"protocolResourceId", doc.resourceId}, {"version", doc.version}, {"commandId", id}};
    for (auto key : {"slotNames", "totalLength", "unitId"})
      if (p.contains(key)) snapshot[key] = p.value(key);
    putState(m.id, "scene-snapshot:" + rid, snapshot);
    auto workset = getState(m.id, "bin-workset");
    auto items = workset.value("items").toArray();
    if (!items.contains(rid)) items.append(rid);
    workset["items"] = items;
    putState(m.id, "bin-workset", workset);
    // The temporary file is in the target directory. Rename never overwrites a
    // competing file. Auto-remove rolls back the new BIN if registration fails.
    require(stage.rename(path), "BIN_SAVE_FAILED", "无法保存组合 BIN，请检查同名文件及目录权限。");
    scope.resolveKind(rid, "command_library");
    require(db.commit(), "STATE_STORE_ERROR", "无法保存场景工作集。");
    stage.setAutoRemove(false);
  } catch (...) { db.rollback(); throw; }
  event(scope, "tc.bin.saved", "OK", "已保存组合 BIN，尚未发送。", {{"count", 1}, {"resourceRef", rid}});
  return {{"status", "OK"}, {"resourceId", rid}, {"file", fileMetadata(path)}, {"payloadHash", digest},
          {"totalBytes", payload.size()}, {"vtcControl", control}, {"sent", false}};
}
}
