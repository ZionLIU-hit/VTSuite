#include "core/SearchMatcher.h"
#include "RpcPageBudget.h"
#include "TcService.h"
#include "RequestGuard.h"
#include "VtcBinPolicy.h"
#include "RuntimeError.h"
#include "core/BinSettingsStore.h"
#include "core/CommandSetService.h"
#include "core/ProtocolTemplates.h"
#include <QCache>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QSaveFile>
#include <QUuid>
#include <QJsonDocument>
#include <QMap>
#include <QRegularExpression>
#include <QSqlQuery>
#include <QSqlError>
#include <algorithm>
#include <utility>
#include <tuple>
namespace vtsuite {
namespace {
using BinIndex = QHash<QString, QJsonObject>;
const QSet<QString> controlNodes{"VXWORK", "VXWORKBB", "VXWORKB", "VXWORKC"};

// Legacy VTC libraries used numbered folders and a shortened resource id.
// Project both versions into the same folder without moving existing BINs.
QString bFolder(QString path, const QJsonObject& meta = {}) {
  static const QRegularExpression old(QStringLiteral("/下拉框指令(?:/[0-9]+[-–—][0-9]+)?$"));
  if (meta.value("sourceCommandId").toString().startsWith("SW_XLSX_MENU_") || isVtcControlBinPath(path)) path.replace(old, QStringLiteral("/B令"));
  return path;
}
// VTC batches are content-addressed. Keep their physical paths and resource
// IDs intact, but merge indexed commands by their relative business folder.
QString catalogFolder(const QString& physical, const QJsonObject& meta) {
  auto path = bFolder(physical, meta);
  if (meta.value("bWorkbook").toBool() || meta.contains("sourceProtocolResourceId")) return path;
  static const QRegularExpression batch(QStringLiteral("/VTC-SW-[0-9a-f]{12}(?=/|$)"), QRegularExpression::CaseInsensitiveOption);
  const auto match = batch.match(path);
  if (!match.hasMatch()) return path;
  // An older workset may have opened the whole library without recording
  // metadata for its nested batches. The reserved path is display-only.
  if (path.mid(match.capturedEnd()) == "/B令" && !meta.contains("sourceCommandId")) return path;
  path.replace(match.capturedStart(), match.capturedLength(), QStringLiteral("/主控导出"));
  return path;
}

bool matchesFolder(const QString& file, const QJsonObject& meta, const QString& prefix) {
  if (file.startsWith(prefix, Qt::CaseInsensitive)) return true;
  const auto physical = QFileInfo(file).path();
  return (catalogFolder(physical, meta) + "/").startsWith(prefix, Qt::CaseInsensitive)
      || (bFolder(physical, meta) + "/").startsWith(prefix, Qt::CaseInsensitive);
}

void addDisplayFolder(QJsonObject& row, const QJsonObject& meta) {
  const auto physical = QFileInfo(row.value("path").toString()).path();
  const auto display = catalogFolder(physical, meta);
  if (display != physical) row["displayFolder"] = display;
}

// The first workbook column is a stable row key. The user-facing code can
// repeat across rows, so never use it for ordering or resource identity.
QString bSerial(const QJsonObject& meta) {
  if (!meta.contains("vtcNode") || meta.contains("sourceProtocolResourceId")) return {};
  static const QRegularExpression pattern(QStringLiteral("^SW_XLSX_MENU_([0-9]+)$"));
  const auto match = pattern.match(meta.value("sourceCommandId").toString());
  return match.hasMatch() ? meta.value("bNumber").toString(match.captured(1)) : QString{};
}

QString bCommandCode(const QString& description, const QString& serial) {
  static const QRegularExpression pattern(QStringLiteral("(?<![A-Za-z0-9_])([A-Za-z][Zz][0-9]{1,12})(?![A-Za-z0-9_])"));
  const auto text = description.trimmed();
  auto matches = pattern.globalMatch(text);
  if (!matches.hasNext()) return serial;
  const auto match = matches.next();
  if (matches.hasNext() || (match.capturedStart() != 0 && match.capturedEnd() != text.size())) return serial;
  return match.captured(1).toUpper();
}

QJsonObject bMetadata(QJsonObject meta) {
  const auto serial = bSerial(meta);
  const auto id = meta.value("sourceCommandId").toString();
  if (!meta.contains("vtcNode") || meta.contains("sourceProtocolResourceId") || !id.startsWith("SW_")) return meta;
  // A workbook serial and a legacy SW_ key are source identities, not display codes.
  // Keep the original name for subsequent reads/edits and import conflict detection.
  const auto name = meta.value("commandName").toString().trimmed();
  const auto original = meta.value("vtcOriginalName").toString(meta.value("editBaseName").toString(name));
  static const QRegularExpression prefix(QStringLiteral("^([Bb][Zz][0-9]{1,12})(?![0-9])[\\s_—–－-]*"));
  const auto match = prefix.match(original);
  const auto named = match.captured(1).toUpper();
  auto code = named;
  if (!serial.isEmpty()) {
    meta["category"] = "B令";
    const auto explicitCode = bCommandCode(meta.value("bDescription").toString(), {});
    code = explicitCode.isEmpty() ? (named.isEmpty() ? serial : named) : explicitCode;
  }
  if (!code.isEmpty()) meta["commandCode"] = code;
  if (match.hasMatch() && code == named) {
    meta["vtcOriginalName"] = original;
    const auto remainder = name.mid(match.capturedEnd()).trimmed();
    if (name == original && !remainder.isEmpty()) meta["commandName"] = remainder;
  }
  return meta;
}

// Metadata is scoped to the model. Only rows resolved against the current
// resource scope may be exposed to the client.
BinIndex binIndex(QSqlDatabase db, const QString& modelId) {
  QSqlQuery records(db);
  records.prepare("SELECT key,body FROM tc_state WHERE modelId=? AND key GLOB 'bin-meta:*'");
  records.addBindValue(modelId);
  require(records.exec(), "STATE_STORE_ERROR", records.lastError().text());
  BinIndex index;
  while (records.next()) index.insert(records.value(0).toString().mid(9),
      bMetadata(QJsonDocument::fromJson(records.value(1).toByteArray()).object()));
  // A generated BIN may have both a directory-relative ID and an explicit
  // file registration. Prefer the current file record when checking numbers.
  QHash<QString, QJsonObject> registered;
  for (auto it = index.cbegin(); it != index.cend(); ++it) {
    const auto tag = it->value("generatedIdentityId").toString();
    if (!tag.isEmpty() && it->value("registeredCopy").toBool()) registered.insert(tag, it.value());
  }
  if (!registered.isEmpty()) for (auto it = index.begin(); it != index.end(); ++it) {
    const auto tag = it->value("generatedIdentityId").toString();
    const auto found = registered.constFind(tag);
    if (found != registered.cend() && !it->value("registeredCopy").toBool())
      for (const auto key : {"commandCode", "commandName", "category", "defaultInterfaceId"})
        (*it)[key] = found->value(key);
  }
  return index;
}


QJsonObject vtcBinding(const QString& key, const QJsonObject& entry, QSet<QString>& seen, bool workbook) {
  static const QRegularExpression sha256(QStringLiteral("^[a-fA-F0-9]{64}$"));
  static const QRegularExpression identifier(QStringLiteral("^[A-Za-z0-9_-]{1,160}$"));
  const auto binding = entry.value("main_control_binding").toObject();
  const auto control = binding.value("sunwise_control").toObject();
  const auto node = control.value("node").toString();
  const auto id = entry.value("resource_id").toString();
  const auto hash = binding.value("sha256").toString().toLower();
  const auto name = binding.value("name").toString().trimmed();
  const auto target = entry.value("target_type").toString();
  require((!entry.contains("target_type") || target == "standard" || target == "dynamics")
          && entry.value("binary_payload_semantics") == "command_payload"
          && identifier.match(id).hasMatch() && !seen.contains(id) && !name.isEmpty() && name.size() <= 160
          && sha256.match(hash).hasMatch() && controlNodes.contains(node)
          && control.value("function_id").toInt(-1) >= 0 && control.value("interface_id").toInt(-1) >= 0
          && control.value("unit_id").toInt(-1) >= 0,
          "VTC_INDEX_INVALID", "请核对 VTC 主控索引、源编号及绑定信息：" + key);
  seen.insert(id);
  auto category = QFileInfo(key).path();
  if (category == ".") category.clear();
  const auto code = id.size() > 17 ? "SW_" + id.right(8) : id;
  QJsonObject meta{
    {"commandName", name}, {"commandCode", code}, {"sourceCommandId", id},
    {"category", category}, {"catalogHash", hash}, {"targetType", target.isEmpty() ? QStringLiteral("standard") : target},
    {"payloadSemantics", "command_payload"}, {"vtcNode", node}, {"vtcControl", control}};
  if (id.startsWith("SW_XLSX_MENU_")) {
    const auto number = binding.value("b_number").toString();
    if (!number.isEmpty()) {
      static const QRegularExpression digits(QStringLiteral("^[0-9]{1,12}$"));
      require(digits.match(number).hasMatch() && id == "SW_XLSX_MENU_" + number.rightJustified(4, '0'),
              "VTC_INDEX_INVALID", "B 令编号与索引不一致。");
      meta["bNumber"] = number;
    }
    meta["bDescription"] = binding.value("description").toString().left(256);
    if (workbook) meta["bWorkbook"] = true;
  }
  return bMetadata(meta);
}

// The Host has verified each original BIN against the manifest before publishing
// the directory. Opening it reads only the sidecar and the registered file list.
// Bind via actual enumerated paths, never by following a path from the JSON.
BinIndex vtcControlMetadata(const ResourceScope& scope, const QString& directory,
                            const QString& source, const QString& relative, const QJsonArray& files, bool subset = false) {
  if (!isVtcControlBinPath(QFileInfo(directory).fileName())) {
    // Opening the library root or just a business subfolder must use the
    // same bindings as opening an individual batch. Never enumerate siblings.
    QMap<QString, QJsonArray> batches;
    for (const auto& file : files) {
      const auto path = file.toObject().value("path").toString();
      if (!isVtcControlBinPath(path)) continue;
      auto dir = QFileInfo(path).path();
      while (isVtcControlBinPath(dir) && !isVtcControlBinPath(QFileInfo(dir).fileName()))
        dir = QFileInfo(dir).path();
      if (isVtcControlBinPath(dir)) batches[dir].append(file);
    }
    BinIndex result;
    for (auto it = batches.cbegin(); it != batches.cend(); ++it) {
      const auto suffix = QDir(directory).relativeFilePath(it.key());
      const auto key = QDir::cleanPath(relative.isEmpty() ? suffix : relative + "/" + suffix);
      if (key == ".." || key.startsWith("../")) continue; // Outside this registration.
      const auto batch = vtcControlMetadata(scope, it.key(), source, key == "." ? QString() : key, it.value(),
                                           suffix == ".." || suffix.startsWith("../"));
      result.insert(batch);
    }
    return result;
  }
  const auto settingsId = ResourceScope::id(source, relative.isEmpty() ? "bin-settings.json" : relative + "/bin-settings.json");
  const auto manifest = QJsonDocument::fromJson(readBounded(scope.resolveKind(settingsId, "command_library"),
                                                           32LL * 1024 * 1024)).object();
  const auto bins = manifest.value("bins").toObject();
  require(manifest.value("schema_version") == "1.0" && !bins.isEmpty() && (subset || bins.size() == files.size()),
          "VTC_INDEX_INVALID", "VTC 指令索引版本或文件数量不匹配。");
  const QDir root(directory);
  BinIndex index;
  QSet<QString> seen;
  for (const auto& value : files) {
    RequestGuard::checkpoint();
    const auto row = value.toObject();
    const auto key = root.relativeFilePath(row.value("path").toString());
    const auto entry = bins.value(key).toObject();
    index.insert(row.value("resourceId").toString(), vtcBinding(key, entry, seen, manifest.value("b_commands").toBool()));
  }
  return index;
}


// Reopening an unchanged import must not overwrite a working copy.
QJsonObject mergedBinding(const QJsonObject& saved, const QJsonObject& imported) {
  if (!saved.contains("editRevision") && !saved.contains("controlRevision")) return imported;
  if (imported.isEmpty()) return saved;
  auto result = saved;
  if (saved.value("editBaseHash") != imported.value("catalogHash") ||
      saved.value("sourceCommandId") != imported.value("sourceCommandId") ||
      (saved.contains("editBinding") && saved.value("editBinding") != imported.value("vtcControl")) ||
      (saved.contains("editBaseName") && saved.value("editBaseName") != imported.value("commandName")
       && saved.value("editBaseName") != imported.value("vtcOriginalName")))
    result["editConflict"] = true;
  return result;
}

// A user-selected folder may also contain unrelated BINs. Its workbook
// describes only direct, numeric children and must never claim the whole tree.
BinIndex directWorkbook(const QString& file) {
  const auto manifest = QJsonDocument::fromJson(readBounded(file, 32LL * 1024 * 1024)).object();
  const auto bins = manifest.value("bins").toObject();
  require(manifest.value("schema_version") == "1.0" && manifest.value("b_commands").toBool()
          && !bins.isEmpty() && bins.size() <= 10000, "VTC_INDEX_INVALID", "B 令工作簿索引无效。");
  BinIndex bindings;
  QSet<QString> seen;
  static const QRegularExpression name(QStringLiteral("^[0-9]{4,12}[.]bin$"));
  for (auto it = bins.begin(); it != bins.end(); ++it) {
    RequestGuard::checkpoint();
    const auto key = it.key();
    const auto entry = it.value().toObject();
    require(name.match(key).hasMatch() && entry.value("resource_id") == "SW_XLSX_MENU_" + key.chopped(4),
            "VTC_INDEX_INVALID", "B 令文件名与序号不一致。");
    bindings.insert(key, vtcBinding(key, entry, seen, true));
  }
  return bindings;
}

// Original VTC trees are registered in place, without the managed VTC-SW-*
// prefix. Read each applicable sidecar at most once per call. Never open a
// filename supplied by the manifest: only compare it with scoped BIN paths.
class RegisteredVtc {
public:
  explicit RegisteredVtc(const ResourceScope& scope) : scope_(scope) {}

  QJsonObject lookup(const QString& file) {
    if (isVtcControlBinPath(file)) return {};
    const auto leaf = QFileInfo(file).path();
    if (!checked_.contains(leaf)) {
      QJsonObject owner;
      QString root;
      for (const auto& v : scope_.sources) {
        const auto source = v.toObject();
        if (source.value("resourceKind") != "command_library" || source.value("type") != "directory") continue;
        const auto candidate = QDir::cleanPath(QDir::fromNativeSeparators(source.value("absolutePath").toString()));
        if ((root.isEmpty() || candidate.size() < root.size()) && file.startsWith(candidate + '/', Qt::CaseInsensitive)) {
          owner = source;
          root = candidate;
        }
      }
      if (!root.isEmpty()) {
        QString dir = leaf;
        while (dir.size() >= root.size() && !checked_.contains(dir)) {
          checked_.insert(dir);
          const auto workbook = dir + "/.vtc-b-workbook.json";
          if (QFileInfo::exists(workbook)) {
            const auto id = ResourceScope::id(owner.value("id").toString(), QDir(root).relativeFilePath(workbook));
            const auto rows = directWorkbook(scope_.resolveKind(id, "command_library"));
            for (auto it = rows.cbegin(); it != rows.cend(); ++it) {
              const auto key = (dir + '/' + it.key()).toCaseFolded();
              require(!bindings_.contains(key), "VTC_INDEX_INVALID", "B 令工作簿与已有指令库索引重复。");
              bindings_.insert(key, it.value());
            }
          }
          const auto settings = dir + "/bin-settings.json";
          const auto master = dir + "/.vtc-master.json";
          const bool consolidated = dir == root + "/主控导出" && QFileInfo::exists(master);
          if (consolidated || QFileInfo::exists(settings)) {
            const auto sid = owner.value("id").toString();
            const auto id = ResourceScope::id(sid, QDir(root).relativeFilePath(settings));
            QString expected;
            if (consolidated) {
              const auto mapId = ResourceScope::id(sid, QDir(root).relativeFilePath(master));
              const auto index = readBounded(scope_.resolveKind(mapId, "command_library"), 8LL * 1024 * 1024);
              expected = QJsonDocument::fromJson(index).object().value("settingsSha256").toString();
              require(expected.size() == 64, "VTC_INDEX_INVALID", "主控导出缺少指令索引校验值。");
            }
            load(dir, scope_.resolveKind(id, "command_library"), expected);
          }
          if (dir.size() == root.size()) break;
          dir = QFileInfo(dir).path();
        }
      }
    }
    const auto key = file.toCaseFolded();
    if (bindings_.contains(key)) return bindings_.value(key);
    for (const auto& root : roots_)
      if (key.startsWith(root)) return {{"vtcNode", "未绑定"}, {"vtcUnindexed", true}};
    return {};
  }

  void apply(const QJsonArray& files, BinIndex& index) {
    for (const auto& item : files) {
      const auto row = item.toObject();
      const auto fresh = lookup(row.value("path").toString());
      if (!fresh.isEmpty()) {
        const auto id = row.value("resourceId").toString();
        index.insert(id, mergedBinding(index.value(id), fresh));
      }
    }
  }

private:
  void load(const QString& dir, const QString& file, const QString& expected) {
    // Scope resolution and a fresh read are mandatory, including at dispatch.
    // Reuse only a standalone validated index. A second sidecar must always run
    // the collision checks against the bindings accumulated by this request.
    const auto bytes = readBounded(file, 32LL * 1024 * 1024);
    require(expected.isEmpty() || QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex() == expected.toLatin1(),
            "VTC_INDEX_INVALID", "主控导出索引已改变，请核对原资料。");
    const auto prefix = dir.toCaseFolded() + '/';
    const bool standalone = roots_.isEmpty() && bindings_.isEmpty();
    struct ValidatedIndex { QByteArray bytes; QString prefix; BinIndex bindings; };
    static thread_local QCache<QPair<QString, QString>, ValidatedIndex> cache(32 * 1024 * 1024);
    const auto cacheKey = qMakePair(scope_.modelId, file);
    if (standalone) {
      const auto* saved = cache.object(cacheKey);
      if (saved && saved->prefix == prefix && saved->bytes == bytes) {
        roots_.append(prefix);
        bindings_ = saved->bindings; // QHash detaches on any subsequent merge.
        return;
      }
    }
    const auto manifest = QJsonDocument::fromJson(bytes).object();
    const auto bins = manifest.value("bins").toObject();
    bool control = false;
    for (auto it = bins.begin(); it != bins.end(); ++it)
      if (it.value().toObject().value("main_control_binding").toObject().contains("sunwise_control")) {
        control = true;
        break;
      }
    if (!control) {
      require(!bytes.contains("\"sunwise_control\""), "VTC_INDEX_INVALID", "无法识别 VTC 主控索引。");
      return;
    }
    require(manifest.value("schema_version") == "1.0", "VTC_INDEX_INVALID", "VTC 主控索引版本不匹配。");
    roots_.append(prefix);
    QSet<QString> seen;
    for (auto it = bins.begin(); it != bins.end(); ++it) {
      RequestGuard::checkpoint();
      const auto key = QDir::fromNativeSeparators(it.key());
      const auto entry = it.value().toObject();
      if (!entry.contains("main_control_binding")) continue;
      const auto path = prefix + key.toCaseFolded();
      require(!key.isEmpty() && key == QDir::cleanPath(key) && !QDir::isAbsolutePath(key)
          && !key.startsWith("../") && !key.contains(':') && !bindings_.contains(path),
          "VTC_INDEX_INVALID", "主控索引中的相对路径无效或重复：" + key);
      bindings_.insert(path, vtcBinding(key, entry, seen, false));
    }
    if (standalone) {
      // Charge for the source, decoded JSON, and the per-row path and metadata.
      const auto cost = 3 * bytes.size() + bindings_.size() * (2048 + 2 * prefix.size());
      if (cost <= cache.maxCost())
        cache.insert(cacheKey, new ValidatedIndex{bytes, prefix, bindings_}, cost);
    }
  }

  const ResourceScope& scope_;
  QSet<QString> checked_;
  QStringList roots_;
  BinIndex bindings_;
};

QJsonObject withVtcPolicy(const QString& path, QJsonObject metadata) {
  if (isVtcControlBinPath(path)) {
    if (!metadata.contains("vtcNode")) metadata.insert("vtcNode", "未绑定");
    if (!metadata.contains("targetType")) metadata.insert("targetType", "standard");
    metadata.insert("payloadSemantics", "command_payload");
  }
  return bMetadata(metadata);
}

// Partial assignments preserve the other dimension of the *effective* route.
// Resolve against the whole opened workset, not just the UI page. Unknown or
// ambiguous bindings never fall back to a newly selected transport.
struct BatchBindings {
  QHash<QString, QJsonObject> routes;
  QHash<QString, QString> remap;
  QHash<QString, QString> automatic;
  QJsonArray groups;

  BatchBindings(const QJsonObject& settings, const QJsonObject& params)
      : groups(params.value("groupRules").toArray()) {
    for (const auto key : {"standard", "dynamics"}) {
      routes.insert(key, settings.value(key).toObject());
    }
    QSet<QString> defaults;
    const auto defaultIds = params.value("defaultRouteIds").toArray();
    for (const auto& id : defaultIds) defaults.insert(id.toString());
    QHash<QString, QStringList> preferred, candidates;
    const auto named = settings.value("routes").toArray();
    for (const auto& value : named) {
      const auto item = value.toObject();
      const auto id = item.value("interfaceId").toString();
      require(!id.isEmpty() && !routes.contains(id), "INTERFACE_CHANGED", "当前型号的接口标识无效或重复。");
      routes.insert(id, item);
      if (!unprefixedControl(item) || !enabled(id)) continue;
      const auto node = item.value("controlNode").toString();
      candidates[node].append(id);
      if (defaults.contains(id)) preferred[node].append(id);
    }
    // Match the operator UI: unique endpoint default, then unique candidate.
    for (auto it = candidates.cbegin(); it != candidates.cend(); ++it) {
      const auto& node = it.key();
      if (preferred.value(node).size() == 1) automatic.insert(node, preferred.value(node).first());
      else if (it.value().size() == 1) automatic.insert(node, it.value().first());
    }
    const auto mapping = params.value("routeMap").toArray();
    for (const auto& value : mapping) {
      const auto pair = value.toObject();
      const auto from = pair.value("from").toString(), to = pair.value("to").toString();
      require(!from.isEmpty() && !to.isEmpty() && !remap.contains(from), "INVALID_ARGUMENT", "批量接口映射无效或重复。");
      remap.insert(from, to);
    }
  }

  bool enabled(const QString& route) const {
    const auto item = routes.value(route);
    return item.value("enabled").toBool() && !item.value("deleted").toBool();
  }

  static bool unprefixedControl(const QJsonObject& item) {
    return item.value("standardEnvelope") == "sunwise_control" && item.value("wrapStandard").toBool() &&
        !item.value("completeDatagramOnly").toBool() && !item.contains("controlPrefixHex") && !item.contains("controlSuffixHex");
  }

  QString original(const QJsonObject& meta, const QString& family) const {
    const auto assigned = meta.value("defaultInterfaceId").toString();
    if (!assigned.isEmpty()) return assigned;
    const auto node = meta.value("vtcNode").toString();
    const auto semantics = meta.value("payloadSemantics").toString("command_payload");
    const bool bound = node.isEmpty() && (meta.contains("vtcControl") || meta.contains("vtcControlOverride"));
    for (const auto& value : groups) {
      const auto group = value.toObject();
      if (group.value("targetType").toString(family) == family && group.value("payloadSemantics") == semantics &&
          group.value("node").toString() == node && group.value("hasControl").toBool() == bound)
        return group.value("interfaceId").toString();
    }
    if (node.isEmpty()) return bound ? QString{} : family;
    return automatic.value(node);
  }
};

bool matchesBin(const QString& name, const QJsonObject& meta, const SearchMatcher& matches) {
  if (matches.empty()) return true;
  const auto category = meta.value("category").toString();
  const auto code = meta.value("commandCode").toString();
  const auto source = meta.value("sourceCommandId").toString();
  const bool indexed = meta.contains("vtcNode");
  return matches({name, code, meta.value("commandName").toString(),
                  category.isEmpty() ? QStringLiteral("未分类") : category, source, meta.value("bNumber").toString(),
                  meta.value("bDescription").toString(), indexed ? vtcSearchAlias(code, true) : QString(),
                  indexed ? vtcSearchAlias(source) : QString(), indexed ? vtcSearchAlias(source, true) : QString(),
                  meta.value("vtcOriginalName").toString()});
}

// Workset ids are persisted across restarts. They are not proof of a current
// registration. Ignore stale entries without dropping temporarily offline ids
// or modifying the workset during a paged read.
QString openedBin(const ResourceScope& scope, const QString& id) {
  try {
    const auto file = scope.resolveKind(id, "command_library");
    return file.endsWith(".bin", Qt::CaseInsensitive) ? file : QString{};
  } catch (const RuntimeError& error) {
    if (error.code == "REQUEST_CANCELLED" || error.code == "REQUEST_TIMEOUT") throw;
    return {};
  }
}

void applyCatalogFields(QJsonObject& meta, const QJsonObject& patch) {
  for (const auto key : {"commandCode", "commandName", "category"}) {
    if (!patch.contains(key)) continue;
    QString value = patch.value(key).toString().trimmed();
    const bool code = QString::fromLatin1(key) == "commandCode";
    if (code) value = value.toUpper();
    const int maxLength = code ? 48 : QString::fromLatin1(key) == "category" ? 64 : 160;
    require(patch.value(key).isString() && value.size() <= maxLength
        && !value.contains(QRegularExpression(QStringLiteral("[\\x00-\\x1f\\x7f]")))
        && (!code || !value.contains(QRegularExpression(QStringLiteral("\\s")))),
        "INVALID_BIN_CATALOG", "成品编号不得含空格，编号、分类和名称分别最多 48、64、160 字符。");
    if (value.isEmpty()) meta.remove(key);
    else meta.insert(key, value);
  }
}

void patchCatalog(QJsonObject& meta, const QJsonObject& patch, const QString& rid,
                  const QString& file, const BinIndex& index, const ResourceScope& scope) {
  applyCatalogFields(meta, patch);
  const auto code = meta.value("commandCode").toString();
  if (!code.isEmpty()) {
    for (auto it = index.constBegin(); it != index.constEnd(); ++it) {
      if (it.key() == rid || it.value().value("commandCode").toString().compare(code, Qt::CaseInsensitive) != 0) continue;
      QString existing;
      try { existing = scope.resolveKind(it.key(), "command_library"); }
      catch (const RuntimeError&) { continue; } // Removed / unregistered.
      if (existing.compare(file, Qt::CaseInsensitive) == 0) continue;
      throw RuntimeError("BIN_CODE_CONFLICT", QStringLiteral("编号 %1 已用于 %2，请改用其他编号。")
                          .arg(code, QFileInfo(existing).fileName()));
    }
  }
  if (code.isEmpty() && !meta.contains("commandName") && !meta.contains("category") && !meta.contains("vtcControl")) {
    meta.remove("catalogHash");
    return;
  }
  const auto hash = meta.contains("editRevision") ? meta.value("catalogHash").toString() : fileVersion(file, 512LL * 1024 * 1024);
  require(patch.value("reviewedHash").toString() == hash,
      "RESOURCE_CHANGED", "请校验当前 BIN 并核对内容后再保存成品信息。");
  meta["catalogHash"] = hash;
  meta["lastVerifiedHash"] = hash;
  meta["lastVerifiedAt"] = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
}
}
void TcService::patchEditedBinMetadata(QJsonObject& meta, const QJsonObject& input, const QString& rid,
    const QString& file, const ResourceScope& scope, const QString& hash) const {
  QJsonObject changes;
  for (const auto key : {"commandCode", "category", "targetType", "payloadSemantics"}) {
    const auto original = meta.value(key).toString(QString::fromLatin1(key) == "commandCode"
        ? meta.value("sourceCommandId").toString() : QString());
    if (!input.contains(key) || input.value(key) == original) continue;
    require(!meta.contains("vtcNode"), "INVALID_BIN_CATALOG", "主控索引指令不能单独修改编号、分类或内容类型。");
    changes[key] = input.value(key);
  }
  if (changes.contains("targetType")) {
    const auto target = changes.value("targetType");
    require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "无效的发送目标。");
    meta["targetType"] = target;
  }
  if (changes.contains("payloadSemantics")) {
    const auto content = changes.value("payloadSemantics");
    require(content == "command_payload" || content == "full_datagram" || content == "unknown",
            "INVALID_PAYLOAD_SEMANTICS", "BIN 内容语义无效。");
    meta["payloadSemantics"] = content;
  }
  if (changes.contains("commandCode") || changes.contains("category")) {
    changes["reviewedHash"] = hash;
    patchCatalog(meta, changes, rid, file, binIndex(events_.database(), scope.modelId), scope);
  }
}

static QString nextBinCode(const BinIndex& index, const QString& stem) {
  QSet<QString> reserved;
  for (auto it = index.cbegin(); it != index.cend(); ++it) {
    const auto code = it->value("commandCode").toString().toUpper();
    if (!code.isEmpty()) reserved.insert(code);
  }
  for (int ordinal = 1; ; ++ordinal) {
    const auto code = stem + '-' + QString::number(ordinal).rightJustified(3, '0');
    if (!reserved.contains(code.toUpper())) return code;
  }
}

QJsonObject TcService::generatedIdentity(const ResourceScope& scope, const QJsonObject& requested,
    const QString& commandId, const QString& name, const QString& category, const QString& outputPath) const {
  RegisteredVtc registered(scope);
  requireOrdinaryBin(outputPath, registered.lookup(outputPath));
  QJsonObject fields{{"commandName", name.left(160)}, {"category", category.left(64)}};
  applyCatalogFields(fields, requested);
  require(!fields.value("commandName").toString().isEmpty(), "INVALID_BIN_CATALOG", "请填写成品指令名称。");
  const auto index = binIndex(events_.database(), scope.modelId);
  const auto requestedCode = fields.value("commandCode").toString();
  auto stem = commandId.toUpper().left(36).replace(QRegularExpression(QStringLiteral("[\\s\\x00-\\x1f\\x7f]+")), "_");
  if (stem.isEmpty() || stem.startsWith("SW_")) stem = "TC";
  if (requestedCode.isEmpty()) fields["commandCode"] = nextBinCode(index, stem);
  else {
    for (auto it = index.cbegin(); it != index.cend(); ++it) {
      if (it->value("commandCode").toString().toUpper() != requestedCode) continue;
      QString existing;
      try { existing = scope.resolveKind(it.key(), "command_library"); }
      catch (const RuntimeError&) { continue; }
      throw RuntimeError("BIN_CODE_CONFLICT", QStringLiteral("编号 %1 已用于 %2，请改用其他编号。")
                         .arg(requestedCode, QFileInfo(existing).fileName()));
    }
  }
  fields["generatedIdentityId"] = QUuid::createUuid().toString(QUuid::WithoutBraces);
  return fields;
}

// The registry is authoritative for managed artifacts. The SQLite view
// follows only an edit whose unique marker survived the atomic registry
// replacement. Recovery never re-creates a payload or sends a command.
void TcService::reconcileMetadata(TcModel& m) {
  const auto pending = getState(m.id, "bin-metadata-intent");
  if (!pending.isEmpty()) {
    auto* artifact = m.catalog.findBinaryByResourceId(pending.value("artifactId").toString());
    const bool committed = artifact && !pending.value("operationId").toString().isEmpty() &&
      artifact->resourceSha256 == pending.value("sha256").toString() &&
      artifact->metadata.value("vtsuite_edit_id") == pending.value("operationId");
    auto& db = events_.database();
    require(db.transaction(), "STATE_STORE_ERROR", "无法核对制品元数据。");
    try {
      if (committed)
        putState(m.id, "bin-meta:" + pending.value("resourceId").toString(), pending.value("metadata").toObject());
      putState(m.id, "bin-metadata-intent", {});
      require(db.commit(), "STATE_STORE_ERROR", "无法提交制品元数据。");
    } catch (...) {
      db.rollback();
      throw;
    }
  }
  m.reconcileMetadata = false;
}

QJsonObject TcService::bin(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  const bool routeBatch = method == "tc.bin.edit.routePreview" || method == "tc.bin.edit.routeApply";
  if (!routeBatch && method.startsWith("tc.bin.edit.")) return editBin(method,p,scope,m);
  auto state = getState(m.id, "bin-workset"); auto items = state.value("items").toArray();
  const auto rid = scope.stableCommandId(p.value("resourceId").toString());
  RegisteredVtc registered(scope);
  if (routeBatch) {
    // Never enumerate an operator-supplied path. Only intersect the current
    // model's opened BINs with one folder prefix or an explicit selection.
    require(scope.actor.value("kind") == "ui", "MODEL_SCOPE_DENIED", "仅可在指令库中批量设置接口。");
    const auto requestedRoute = p.value("defaultInterfaceId").toString();
    const bool split = p.value("splitAssignment").toBool();
    const bool partial = p.contains("routeMap");
    const auto revision = p.value("interfaceRevision").toString();
    const auto target = p.value("targetType").toString();
    const bool inject = p.value("injection").toBool();
    const bool replace = p.value("replaceExisting").toBool();
    auto folder = p.value("folder").toString().replace('\\', '/');
    const auto ids = p.value("resourceIds").toArray();
    require((partial ? split && requestedRoute.isEmpty() && !p.value("routeMap").toArray().isEmpty() : !requestedRoute.isEmpty())
        && (!p.contains("splitAssignment") || p.value("splitAssignment").isBool())
        && (!p.contains("groupRules") || p.value("groupRules").isArray())
        && (!p.contains("defaultRouteIds") || p.value("defaultRouteIds").isArray())
        && !revision.isEmpty() && (target == "standard" || target == "dynamics" || (split && target.isEmpty()))
        && (!inject || (target == "standard" && !split)) && p.value("injection").isBool()
        && p.value("replaceExisting").isBool() && (ids.isEmpty() != folder.isEmpty()),
        "INVALID_ARGUMENT", "请选择接口与一个目录或一组指令。");
    if (!folder.isEmpty()) {
      require(QDir::isAbsolutePath(folder) && !folder.split('/').contains("..") && !folder.split('/').contains("."),
              "INVALID_ARGUMENT", "请从已加载的目录中选择。");
      if (!folder.endsWith('/')) folder.append('/');
    }
    QSet<QString> wanted;
    for (const auto& id : ids) {
      const auto stable = scope.stableCommandId(id.toString());
      require(!stable.isEmpty() && !wanted.contains(stable), "INVALID_ARGUMENT", "指令选择无效。");
      wanted.insert(stable);
    }
    const auto settings = getState(m.id, "interfaces");
    const BatchBindings bindings(settings, p);
    auto db = events_.database();
    auto index = binIndex(db, m.id);
    const auto files = scope.registeredFiles(items, {"bin"}, {}, qint64(p.value("deadlineUtcMs").toDouble()), "command_library");
    registered.apply(files, index);
    QSet<QString> generated;
    for (const auto& artifact : m.catalog.generatedArtifacts()) {
      QString error;
      const auto path = m.catalog.binaryContext().resolveReadPath(artifact.resourcePath, artifact.metadata, &error, artifact.resourceSha256);
      if (!path.isEmpty()) generated.insert(QFileInfo(path).canonicalFilePath().toCaseFolded());
    }
    QMap<QString, QJsonObject> updates;
    QJsonObject skipped, sample;
    QJsonObject routeCounts;
    QCryptographicHash checksum(QCryptographicHash::Sha256);
    int matched = 0;
    auto skip = [&](const QString& reason) { skipped[reason] = skipped.value(reason).toInt() + 1; };
    for (const auto& value : files) {
      RequestGuard::checkpoint();
      const auto row = value.toObject();
      const auto id = row.value("resourceId").toString();
      const auto path = row.value("path").toString();
      auto meta = withVtcPolicy(path, index.value(id));
      if (folder.isEmpty() ? !wanted.remove(id)
          : !matchesFolder(path, meta, folder)) continue;
      ++matched;
      checksum.addData(QJsonDocument(QJsonArray{id,path}).toJson(QJsonDocument::Compact));
      const bool indexed = meta.contains("vtcNode");
      const bool control = indexed || meta.contains("vtcControl") || meta.contains("vtcControlOverride");
      if ((!split && control) || meta.contains("vtcUnindexed") || meta.contains("sceneFrame") ||
          (indexed && (!controlNodes.contains(meta.value("vtcNode").toString()) || !meta.contains("vtcControl"))) ||
          meta.contains("sourceProtocolResourceId") || meta.contains("editConflict") || generated.contains(path.toCaseFolded())) {
        skip("受管指令或已有专用封装"); continue;
      }
      const auto family = meta.value("targetType").toString(vtc::defaultBinTargetType(QFileInfo(path).fileName()));
      const auto semantics = meta.value("payloadSemantics").toString("command_payload");
      const bool complete = split && !control && semantics == "full_datagram";
      if ((!split && !target.isEmpty() && family != target) || (!complete && semantics != "command_payload")) {
        skip("完整报文、未确认或类型不符"); continue;
      }
      auto route = requestedRoute;
      if (partial) {
        const auto prior = bindings.original(meta, family);
        route = bindings.remap.value(prior);
        if (!bindings.enabled(prior) || route.isEmpty() || !bindings.enabled(route)) {
          skip("原接口或封装缺失、停用或无匹配组合"); continue;
        }
      }
      if (meta.value("defaultInterfaceId") == route || (!replace && !meta.value("defaultInterfaceId").toString().isEmpty())) {
        skip("已有默认接口"); continue;
      }
      const auto destination = bindings.routes.value(route);
      if (complete && destination.value("wrapStandard") != false) {
        skip("完整报文只能选择直发接口"); continue;
      }
      if (indexed && !BatchBindings::unprefixedControl(destination)) {
        skip("已含主控数据区，需选不补前后缀的主控封装"); continue;
      }
      if (control && destination.value("standardEnvelope") != "sunwise_control") {
        skip("已指定主控参数，需选主控封装"); continue;
      }
      if (!meta.contains("editRevision") && QFileInfo(path).size() > 65535) {
        skip("文件超过单条指令上限"); continue;
      }
      const auto bytes = workingBin(m.id, id, path, meta, 65535);
      if (bytes.isEmpty() || bytes.startsWith("VTCBIN01")) { skip("空文件或指令容器"); continue; }
      const auto hash = QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
      require(!meta.contains("catalogHash") || meta.value("catalogHash") == hash,
              "RESOURCE_CHANGED", QFileInfo(path).fileName() + " 内容已变化，请重新核对。");
      meta["targetType"] = family;
      meta["payloadSemantics"] = semantics;
      meta["catalogHash"] = hash;
      meta["defaultInterfaceId"] = route;
      try {
        const auto frames = validateEditInterface(m.id, meta, bytes, route, revision, inject);
        if (sample.isEmpty()) sample = {{"file",QFileInfo(path).fileName()}, {"bytes",bytes.size()}, {"defaultInterfaceId",route},
          {"frames",frames.size()}, {"length",frames.first().size()},
          {"hex",QString::fromLatin1(frames.first().left(48).toHex(' ').toUpper())}};
      } catch (const RuntimeError& e) {
        if (e.code == "ALREADY_WRAPPED") { skip("检测到完整外帧"); continue; }
        if (e.code == "DATAGRAM_TOO_LARGE" || e.code == "VTC_PAYLOAD_INVALID") { skip("封装后超长"); continue; }
        if (split && e.code == "VTC_CONTROL_REQUIRED") { skip("缺少主控参数"); continue; }
        if (split && e.code == "FULL_DATAGRAM_REQUIRED") { skip("接口仅接受完整报文"); continue; }
        throw;
      }
      routeCounts[route] = routeCounts.value(route).toInt() + 1;
      updates.insert(id, meta);
    }
    require(wanted.isEmpty() && matched > 0, "RESOURCE_CHANGED", "所选指令已移出工作集，请刷新后重新选择。");
    // Rebuild this digest on apply. A changed file, route or membership invalidates the preview.
    checksum.addData(QJsonDocument(QJsonObject{{"model",m.id},{"route",requestedRoute},{"revision",revision},{"target",target},{"folder",folder},
        {"split",split},{"mapping",p.value("routeMap")},{"groups",p.value("groupRules")},
        {"defaults",p.value("defaultRouteIds")},{"settings",settings},
        {"inject",inject},{"replace",replace},{"matched",matched},{"skipped",skipped}}).toJson(QJsonDocument::Compact));
    for (auto it = updates.cbegin(); it != updates.cend(); ++it) {
      auto stable = it.value();
      stable.remove("lastVerifiedAt"); stable.remove("lastVerifiedHash");
      checksum.addData(QJsonDocument(QJsonArray{it.key(),index.value(it.key()).value("defaultInterfaceId"),stable}).toJson(QJsonDocument::Compact));
    }
    const auto token = QString::fromLatin1(checksum.result().toHex());
    if (method == "tc.bin.edit.routeApply") {
      require(!updates.isEmpty() && p.value("previewToken") == token, "RESOURCE_CHANGED", "预览已变化，请重新核对。");
      require(db.transaction(), "STATE_STORE_ERROR", "无法开始批量设置接口。");
      try {
        require(getState(m.id,"bin-workset") == state, "RESOURCE_CHANGED", "工作集已变化，请重新核对。");
        for (auto it = updates.cbegin(); it != updates.cend(); ++it) {
          RequestGuard::checkpoint();
          auto saved = it.value();
          // Preserve an indexed command's transport-only edit on reopening the
          // library. Its source binding and bytes are still owned by the index.
          if (saved.contains("vtcNode") && !saved.contains("editRevision") && !saved.contains("controlRevision")) {
            saved["controlRevision"] = QUuid::createUuid().toString(QUuid::WithoutBraces);
            saved["editBaseHash"] = saved.value("catalogHash");
            saved["editBinding"] = saved.value("vtcControl");
            saved["editBaseName"] = saved.value("commandName");
          }
          putState(m.id, "bin-meta:" + it.key(), saved);
        }
        require(db.commit(), "STATE_STORE_ERROR", "批量设置接口失败。");
      } catch (...) { db.rollback(); throw; }
    }
    return {{"status","OK"},{"matched",matched},{"count",updates.size()},{"routeCounts",routeCounts},{"skipped",skipped},{"sample",sample},{"previewToken",token}};
  }
  if (method == "tc.bin.list") {
    // folder is a display filter only. Never enumerate or stat the supplied path.
    auto folder = p.value("folder").toString().replace('\\', '/');
    const int folderOffset = p.value("folderOffset").toInt(0);
    require((!p.contains("folder") || p.value("folder").isString())
        && (folder.isEmpty() || QDir::isAbsolutePath(folder)) && folderOffset >= 0,
        "INVALID_ARGUMENT", "指令目录筛选需要绝对路径及有效的分页位置。");
    if (!folder.isEmpty() && !folder.endsWith('/')) folder.append('/');
    const bool openedOnly = p.value("openedOnly").toBool();
    const auto sourceId = p.value("sourceId").toString();
    const auto deadline = qint64(p.value("deadlineUtcMs").toDouble());
    auto all = openedOnly
        ? scope.registeredFiles(items, {"bin"}, sourceId, deadline, "command_library")
        : scope.enumerate({"bin"}, sourceId, deadline, {}, "command_library");
    const SearchMatcher query(p.value("query").toString());
    const auto category = p.value("category").toString();
    const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(100);
    const bool summary = openedOnly && p.value("authoringSummary").toBool() && folder.isEmpty()
        && query.empty() && !p.contains("category") && !p.value("duplicatesOnly").toBool();
    require(offset >= 0 && limit > 0 && limit <= (summary ? 2000 : 500), "INVALID_ARGUMENT", "BIN 分页参数无效。");
    auto index = binIndex(events_.database(), m.id);
    if (summary) {
      // Authoring needs just the opened rows, not the folder tree, routing
      // statistics or payload hashes. Keep the send manager's identity policy.
      QJsonObject response{{"status", "OK"}, {"payloadsRead", 0}, {"total", all.size()}};
      RpcPageBudget budget(response);
      QJsonArray result;
      for (qsizetype i = offset; i < all.size() && result.size() < limit; ++i) {
        RequestGuard::checkpoint();
        const auto row = all.at(i).toObject();
        const auto id = row.value("resourceId").toString();
        const auto path = row.value("path").toString();
        const auto fresh = registered.lookup(path);
        const auto saved = index.value(id);
        const auto meta = withVtcPolicy(path, fresh.isEmpty() ? saved : mergedBinding(saved, fresh));
        QJsonObject fields;
        for (const auto key : {"commandName", "commandCode", "category", "vtcNode", "targetType",
                               "defaultInterfaceId", "specialKind", "enabled", "payloadSemantics", "vtcControl", "vtcControlOverride"})
          if (meta.contains(key)) fields.insert(key, meta.value(key));
        QJsonObject item{{"resourceId", id}, {"path", path}, {"name", row.value("name")},
                         {"state", "OPENED"}, {"metadata", fields}};
        addDisplayFolder(item, meta);
        for (const auto key : {"status", "exists"}) if (row.contains(key)) item.insert(key, row.value(key));
        if (!budget.append(result, item)) break;
      }
      response["items"] = result;
      const auto next = offset + result.size();
      response["nextOffset"] = next < all.size() ? QJsonValue(next) : QJsonValue(QJsonValue::Null);
      return response;
    }
    registered.apply(all, index);
    QHash<QString, int> hashes;
    QSet<QString> groups;
    QMap<QString, int> folders;
    QMap<QString, QSet<QString>> folderSources;
    QMap<std::tuple<QString, QString, QString, bool>, int> routeCounts;
    QSet<QString> opened, unmatched;
    if (!openedOnly) for (const auto& item : items) unmatched.insert(item.toString());
    for (const auto& value : all) {
      const auto row = value.toObject();
      const auto id = row.value("resourceId").toString();
      if (openedOnly || unmatched.remove(id)) opened.insert(id);
      const auto meta = index.value(id);
      const auto physical = QFileInfo(row.value("path").toString()).path();
      const auto display = catalogFolder(physical, meta);
      ++folders[display];
      if (display != physical) folderSources[display].insert(physical);
      const auto hash = meta.value("lastVerifiedHash").toString(meta.value("catalogHash").toString());
      if (!hash.isEmpty()) ++hashes[hash];
      groups.insert(meta.value("category").toString());
      // Count available route groups across the entire workset, before applying
      // the folder, page and search filters. Never read payloads for this.
      if (openedOnly && !meta.value("vtcUnindexed").toBool()) {
        const auto target = meta.value("targetType").toString("standard");
        const auto semantics = meta.value("payloadSemantics").toString("command_payload");
        const auto node = meta.value("vtcNode").toString();
        if ((target == "standard" || target == "dynamics")
            && (semantics == "command_payload" || semantics == "full_datagram")
            && (controlNodes.contains(node) || (!meta.contains("vtcNode") && !isVtcControlBinPath(row.value("path").toString()))))
          ++routeCounts[{target, semantics, node, node.isEmpty() && semantics == "command_payload"
              && (meta.contains("vtcControl") || meta.contains("vtcControlOverride"))}];
      }
    }
    // A later, more specific registration can change the id of an opened
    // file. Match its resolved path only against the authorized enumeration.
    if (!unmatched.isEmpty()) {
      QSet<QString> paths;
      for (const auto& id : std::as_const(unmatched)) {
        const auto path = openedBin(scope, id);
        if (!path.isEmpty()) paths.insert(path.toCaseFolded());
      }
      for (const auto& value : all) {
        const auto row = value.toObject();
        if (paths.contains(row.value("path").toString().toCaseFolded()))
          opened.insert(row.value("resourceId").toString());
      }
    }
    QStringList categories = groups.values(); categories.sort();
    QJsonObject response{{"status", "OK"}, {"payloadsRead", 0}, {"categories", QJsonArray::fromStringList(categories)}};
    response["openedTotal"] = opened.size();
    response["catalogTotal"] = all.size();
    if (openedOnly) {
      QJsonArray routeGroups;
      for (auto it = routeCounts.cbegin(); it != routeCounts.cend(); ++it) {
        const auto& [target, semantics, node, hasControl] = it.key();
        QJsonObject group{{"targetType", target}, {"payloadSemantics", semantics},
                          {"node", node}, {"count", it.value()}};
        if (hasControl) group["hasControl"] = true;
        routeGroups.append(group);
      }
      response["routeGroups"] = routeGroups;
    }
    QJsonArray folderPage;
    RpcPageBudget folderBudget({}, 160 * 1024);
    int folderIndex = 0;
    for (auto it = folders.cbegin(); it != folders.cend(); ++it) {
      if (folderIndex++ < folderOffset) continue;
      QJsonObject entry{{"path", it.key()}, {"count", it.value()}};
      if (folderSources.contains(it.key())) {
        auto sources = folderSources.value(it.key()).values();
        std::sort(sources.begin(), sources.end());
        entry["sourceFolders"] = QJsonArray::fromStringList(sources);
      }
      if (folderPage.size() >= 200 || !folderBudget.append(folderPage, entry)) break;
    }
    response["folders"] = folderPage;
    response["folderNextOffset"] = folderOffset < folders.size() - folderPage.size()
      ? QJsonValue(folderOffset + folderPage.size()) : QJsonValue(QJsonValue::Null);
    RpcPageBudget budget(response);
    QJsonArray result;
    int total = 0;
    bool full = false;
    auto inBFolder = [&](const QJsonObject& row, const QJsonObject& meta) {
      const auto physical = QFileInfo(row.value("path").toString()).path();
      return catalogFolder(physical, meta).compare(folder.chopped(1), Qt::CaseInsensitive) == 0
          || bFolder(physical, meta).compare(folder.chopped(1), Qt::CaseInsensitive) == 0;
    };
    if (folder.endsWith("/B令/") && (isVtcControlBinPath(folder) || std::any_of(all.constBegin(), all.constEnd(), [&](const auto& value) {
      const auto row = value.toObject();
      const auto meta = index.value(row.value("resourceId").toString());
      return meta.value("sourceCommandId").toString().startsWith("SW_XLSX_MENU_")
          && inBFolder(row, meta);
    }))) {
      QMultiMap<qulonglong,QJsonValue> ordered;
      for (const auto& v : std::as_const(all)) {
        const auto row = v.toObject();
        const auto id = row.value("resourceId").toString();
        const auto meta = index.value(id);
        if (!inBFolder(row, meta)) continue;
        const auto serial = bSerial(meta);
        ordered.insert((serial.isEmpty() ? meta.value("commandCode").toString() : serial).toULongLong(), v);
      }
      all = {};
      for (const auto& v : std::as_const(ordered)) all.append(v);
    }
    for (const auto& value : all) {
      auto row = value.toObject();
      const auto id = row.value("resourceId").toString();
      if (!folder.isEmpty() && !matchesFolder(row.value("path").toString(), index.value(id), folder)) continue;
      const auto meta = index.value(id);
      if (!matchesBin(row.value("name").toString(), meta, query)) continue;
      if (p.contains("category") && category != meta.value("category").toString()) continue;
      const auto hash = meta.value("lastVerifiedHash").toString(meta.value("catalogHash").toString());
      const int matches = hashes.value(hash);
      if (p.value("duplicatesOnly").toBool() && matches < 2) continue;
      if (total++ < offset || full || result.size() >= limit) continue;
      if (opened.contains(id)) row["state"] = "OPENED";
      if (meta.contains("editedSize")) row["size"] = meta.value("editedSize");
      row["metadata"] = withVtcPolicy(row.value("path").toString(), meta);
      addDisplayFolder(row, meta);
      row["sameContentCount"] = matches;
      if (!budget.append(result, row)) full = true;
    }
    response["items"] = result;
    response["total"] = total;
    response["nextOffset"] = offset < total - result.size() ? QJsonValue(offset + result.size()) : QJsonValue(QJsonValue::Null);
    return response;
  }
  if (method == "tc.bin.import") {
    const auto file = scope.resolveKind(rid, "command_library", true); const bool directory = QFileInfo(file).isDir();
    requireOrdinaryBin(file, directory ? QJsonObject{} : registered.lookup(file));
    vtc::CommandSetService service; service.configure(&m.catalog, m.catalogPath, m.catalog.binaryContext().binRoot(), m.directory);
    vtc::CommandSetImportResult prepared; QString sourceVersion; bool container = false;
    if (directory) {
      const auto [sid, relative] = ResourceScope::decode(rid); const auto files = scope.enumerate({"bin"}, sid, qint64(p.value("deadlineUtcMs").toDouble()), relative, "command_library");
      require(!files.isEmpty() && files.size() <= 500, "IMPORT_SIZE_LIMIT", "文件夹复制导入需要 1–500 个 BIN；更大目录请分批选择子目录。");
      qint64 total = 0; for (const auto& value : files) total += qint64(value.toObject().value("size").toDouble());
      require(total <= 64LL * 1024 * 1024, "IMPORT_SIZE_LIMIT", "一次复制导入的 BIN 总量不能超过 64 MiB；按需打开目录不受此复制限制。");
      QJsonObject versions; QStringList selectedFiles;
      for (const auto& value : files) {
        const auto entry = value.toObject(); const auto fileId = entry.value("resourceId").toString(), actual = scope.resolve(fileId); requireOrdinaryBin(actual, registered.lookup(actual));
        const auto version = fileVersion(actual);
        versions[fileId] = version; selectedFiles.append(actual);
      }
      prepared = service.prepareImport(file, {}, selectedFiles); require(prepared.failed == 0, "BIN_IMPORT_FAILED", prepared.errors.join('\n'));
      for (auto it = versions.begin(); it != versions.end(); ++it) require(fileVersion(scope.resolve(it.key())) == it.value().toString(), "RESOURCE_CHANGED", "BIN 在导入预览期间发生变化。");
      require(prepared.entries.size() <= 1000, "IMPORT_SIZE_LIMIT", "复制计划超过 1000 条物理指令，请分批导入。");
      sourceVersion = QString::fromLatin1(QCryptographicHash::hash(QJsonDocument(versions).toJson(QJsonDocument::Compact), QCryptographicHash::Sha256).toHex());
    } else {
      sourceVersion = fileVersion(file, 64 * 1024 * 1024); prepared = service.prepareImport(file);
      require(fileVersion(file, 64 * 1024 * 1024) == sourceVersion, "RESOURCE_CHANGED", "导入源文件在解析期间发生变化。");
      QFile header(file); require(header.open(QIODevice::ReadOnly), "BIN_IMPORT_FAILED", header.errorString()); container = header.read(8) == "VTCBIN01";
    }
    require(prepared.failed == 0 && !prepared.entries.isEmpty(), "BIN_IMPORT_FAILED", prepared.errors.join('\n')); const auto sourceMeta = getState(m.id, "bin-meta:" + rid);
    QJsonArray entries; for (auto& entry : prepared.entries) { if (!container) { if (sourceMeta.contains("targetType")) { entry.command.targetType = sourceMeta.value("targetType").toString(); entry.targetTypeConfigured = true; } if (sourceMeta.contains("payloadSemantics")) entry.command.metadata["binary_payload_semantics"] = sourceMeta.value("payloadSemantics"); } const auto decision = p.value("decisions").toObject().value(entry.sourceKey).toString(); if (decision == "skip") entry.decision = vtc::CommandSetImportDecision::Skip; else if (decision == "copy") entry.decision = vtc::CommandSetImportDecision::Copy; else if (!decision.isEmpty()) throw RuntimeError("INVALID_IMPORT_DECISION", "本轮复制导入只允许 skip 或 copy，不覆盖现有产物。"); entries.append(QJsonObject{{"sourceKey", entry.sourceKey}, {"name", entry.command.name}, {"relativePath", entry.command.resourcePath}, {"targetType", entry.command.targetType}, {"payloadSemantics", !container && sourceMeta.contains("payloadSemantics") ? sourceMeta.value("payloadSemantics").toString() : vtc::effectiveBinaryPayloadSemantics(entry.command)}, {"size", double(entry.command.resourceSize)}, {"conflict", !entry.existingId.isEmpty() || entry.existingOnDisk}, {"contentIdentical", entry.contentIdentical}}); }
    if(!p.value("confirmCopy").toBool()){
      const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(1000),1000);
      QJsonObject result{{"status","IMPORT_REVIEW_REQUIRED"},{"sourceVersion",sourceVersion},{"destinationRoot",m.catalog.binaryContext().binRoot()},
        {"entries",QJsonArray{}},{"copiesFiles",true},{"total",entries.size()},{"offset",offset}};
      RpcPageBudget budget(result);QJsonArray page;
      for(int i=offset;i<entries.size()&&page.size()<limit;++i)if(!budget.append(page,entries[i].toObject()))break;
      result["entries"]=page;
      result["nextOffset"]=offset<entries.size()-page.size()?QJsonValue(offset+page.size()):QJsonValue(QJsonValue::Null);
      return result;
    }
    require(scope.actor.value("kind") == "ui" && p.value("expectedVersion").toString() == sourceVersion, "IMPORT_CONFIRMATION_REQUIRED", "复制导入需要用户在界面确认目标目录和当前源文件版本。");
    QJsonObject result; QString error, code; require(service.commitImport(&prepared, false, &result, &code, &error), code.isEmpty() ? "BIN_IMPORT_FAILED" : code, error);
    QJsonArray files; vtc::BinSettingsStore settings; QString settingsError; require(settings.configure(m.catalog.binaryContext().binRoot(), &settingsError), "BIN_METADATA_INVALID", settingsError);
    for (const auto& value : result.value("resources").toArray()) { const auto row = value.toObject(); if (row.value("skipped").toBool()) continue; const auto relative = row.value("relative_path").toString(); QString pathError; const auto path = m.catalog.binaryContext().resolveReadPath(relative, {}, &pathError); require(!path.isEmpty() && QFileInfo::exists(path), "BIN_IMPORT_FAILED", pathError); auto semantics = settings.binaryPayloadSemantics(relative); if (!container && sourceMeta.contains("payloadSemantics")) semantics = sourceMeta.value("payloadSemantics").toString(); else if (semantics == "unknown" || semantics.isEmpty()) semantics = "command_payload"; files.append(QJsonObject{{"path", path}, {"sha256", fileVersion(path)}, {"name", row.value("name")}, {"targetType", settings.targetType(relative)}, {"payloadSemantics", semantics}}); }
    event(scope, "tc.bin.imported", "OK", "已按确认计划导入独立物理 BIN，原文件保留。", {{"resourceRef", rid}, {"count", prepared.entries.size()}}); return {{"status", "OK"}, {"result", result}, {"entries", entries}, {"files", files}, {"destinationRoot", m.catalog.binaryContext().binRoot()}};
  }
  if(method=="tc.bin.workset.openBatch"){
    const auto rows=p.value("rows").toArray();
    const bool scene=p.value("scene").toBool();
    require(!rows.isEmpty() && rows.size() <= (scene ? 1000 : 100),"INVALID_ARGUMENT","批量加入工作集数量无效。");
    if(scene)require(scope.actor.value("kind")=="ui","MODEL_SCOPE_DENIED","请从动力学场景页面登记完整帧。");
    const auto operationId = p.value("registrationId").toString();
    const int offset = p.value("registrationOffset").toInt();
    QJsonArray receiptRows;
    int registeredCount = 0;
    if (!operationId.isEmpty()) {
      const auto receipt = getState(m.id, "artifact-operation:" + operationId);
      receiptRows = receipt.value("rows").toArray();
      registeredCount = getState(m.id, "artifact-registration:" + operationId).value("count").toInt();
      require(receipt.value("state") == "COMPLETE" && offset >= 0 && offset <= registeredCount &&
              offset + rows.size() <= receiptRows.size(), "OPERATION_CONFLICT", "请按原始产物回执顺序恢复登记。");
    }
    int index = offset;
    QList<QPair<QString,QJsonObject>> metadata;
    for(const auto& value:rows){
      const auto row=value.toObject();
      const auto id=row.value("resourceId").toString();
      const auto file=scope.resolveKind(id,"command_library");
      require(QFileInfo(file).suffix().compare("bin",Qt::CaseInsensitive)==0,"BIN_EXTENSION_REQUIRED","需要 BIN 文件。");
      requireOrdinaryBin(file, registered.lookup(file));
      if (!operationId.isEmpty()) {
        const auto expected = receiptRows.at(index++).toObject();
        const auto hash = expected.value("content_sha256").toString(expected.value("sha256").toString());
        require(QFileInfo(expected.value("path").toString()).canonicalFilePath() == QFileInfo(file).canonicalFilePath() &&
                !hash.isEmpty() && fileVersion(file, 512LL * 1024 * 1024).compare(hash, Qt::CaseInsensitive) == 0,
                "RESOURCE_CHANGED", "产物内容与操作回执不一致，已中止工作集登记。");
      }
      const auto target=row.value("targetType").toString();
      const auto semantics=row.value("payloadSemantics").toString();
      require(target.isEmpty()||target=="standard"||target=="dynamics","INVALID_TARGET_TYPE","BIN 目标无效。");
      require(semantics=="command_payload"||semantics=="full_datagram"||semantics=="unknown","INVALID_PAYLOAD_SEMANTICS","BIN 内容语义无效。");
      if(!items.contains(id))items.append(id);
      const auto key="bin-meta:"+id;
      auto meta=getState(m.id,key);
      if (row.contains("generatedAlias")) {
        // Only trust the native record of the very same file. The host supplies
        // the alias, not editable catalog fields or a transport binding.
        const auto alias = row.value("generatedAlias").toString();
        const auto original = getState(m.id, "bin-meta:" + alias);
        require(!scene && !original.value("generatedIdentityId").toString().isEmpty() &&
                scope.resolve(alias).compare(file, Qt::CaseInsensitive) == 0 &&
                original.value("sourceCommandId") == row.value("sourceCommandId") &&
                original.value("catalogHash") == fileVersion(file, 512LL * 1024 * 1024),
                "RESOURCE_CHANGED", "成品指令或来源记录已变化，请重新核对。");
        if (meta.value("generatedIdentityId") != original.value("generatedIdentityId")) {
          meta = original;
          meta["registeredCopy"] = true;
          const auto snapshot = getState(m.id, "scene-snapshot:" + alias);
          if (!snapshot.isEmpty()) metadata.append({"scene-snapshot:" + id, snapshot});
        }
      }
      if(scene){
        const auto name=row.value("name").toString();
        const auto sceneKind=p.value("sceneKind").toString(target=="dynamics"?"dynamics":"obd");
        require((sceneKind=="dynamics" || sceneKind=="obd") && semantics=="full_datagram" && !target.isEmpty() && !name.trimmed().isEmpty() && name.size()<=160,
                "INVALID_SCENE","场景帧缺少指令名称或接口。");
        const auto hash=fileVersion(file,65507);
        require(hash==row.value("hash").toString() && QFileInfo(file).size()==row.value("size").toInt(),
                "RESOURCE_CHANGED","场景帧已变化，请重新生成。");
        require(meta.isEmpty() || (meta.value("catalogHash")==hash &&
                (meta.value("targetType")==target || (sceneKind=="dynamics" && meta.value("targetType")=="dynamics" && target=="standard")) &&
                meta.value("payloadSemantics")==semantics && meta.value("commandName")==name &&
                meta.value("commandCode").toString().isEmpty() && meta.value("sourceCommandId").toString().isEmpty()),
                "RESOURCE_CHANGED","已有场景帧的接口或元数据已变化，请另存场景。");
        meta["sceneFrame"]=QJsonObject{{"number",int(metadata.size()+1)},{"total",int(rows.size())}};
        meta["commandName"]=name;
        meta["catalogHash"]=hash;
        meta["category"]=sceneKind=="dynamics"?"动力学场景":"模拟源场景";
      }
      if(!meta.contains("targetType")&&!target.isEmpty())meta["targetType"]=target;
      if(!row.value("sourceCommandId").toString().isEmpty())meta["sourceCommandId"]=row.value("sourceCommandId").toString().left(160);
      if(!meta.contains("payloadSemantics"))meta["payloadSemantics"]=semantics;
      metadata.append({key,meta});
    }
    auto db=events_.database();
    require(db.transaction(),"STATE_STORE_ERROR","无法开始工作集登记。");
    try{
      for(const auto& entry:metadata)putState(m.id,entry.first,entry.second);
      state["items"]=items;putState(m.id,"bin-workset",state);
      if (!operationId.isEmpty() && index > registeredCount)
        putState(m.id, "artifact-registration:" + operationId, {{"count", index}});
      require(db.commit(),"STATE_STORE_ERROR","无法保存工作集登记。");
    }catch(...){db.rollback();throw;}
    return {{"status","OK"},{"count",rows.size()}};
  }
  if (method == "tc.bin.workset.openFile") {
    const auto file = scope.resolveKind(rid, "command_library"); require(QFileInfo(file).suffix().compare("bin", Qt::CaseInsensitive) == 0, "BIN_EXTENSION_REQUIRED", "需要 BIN 文件。");
    const auto binding = registered.lookup(file);
    require(!binding.contains("vtcUnindexed"), "VTC_INDEX_INVALID", "BIN 未在主控索引中登记。");
    auto meta = getState(m.id, "bin-meta:" + rid);
    if (!binding.isEmpty()) {
      meta = mergedBinding(meta, binding);
      putState(m.id, "bin-meta:" + rid, meta);
    } else if (p.value("assignImportCode").toBool() && meta.value("commandCode").toString().isEmpty()
               && meta.value("sourceCommandId").toString().isEmpty() && !meta.contains("sceneFrame") && !meta.contains("vtcNode")) {
      auto stem = p.value("scope").toObject().value("modelName").toString().trimmed();
      stem.replace(QRegularExpression(QStringLiteral("[\\s\\x00-\\x1f\\x7f]+")), "_");
      meta["commandCode"] = nextBinCode(binIndex(events_.database(), m.id), stem.isEmpty() ? "BIN" : stem.left(40));
      putState(m.id, "bin-meta:" + rid, meta);
    }
    if (!items.contains(rid)) items.append(rid); state["items"] = items; putState(m.id, "bin-workset", state);
    event(scope, "tc.bin.opened", "OPENED", "BIN 已加入工作集，尚未读取报文字节。", {{"resourceRef", rid}});
    return {{"status", "OK"}, {"resourceId", rid}, {"state", "OPENED"}, {"file", fileMetadata(file)}, {"commandCode", meta.value("commandCode")}};
  }
  if (method == "tc.bin.workset.openDirectory") {
    const auto directory = scope.resolveKind(rid, "command_library", true); require(QFileInfo(directory).isDir(), "DIRECTORY_REQUIRED", "需要目录来源。"); const auto [sid, relative] = ResourceScope::decode(rid);
    const bool workbookOnly = p.value("workbookOnly").toBool();
    QJsonArray files;
    BinIndex index;
    int count = 0;
    if (workbookOnly) {
      require(scope.actor.value("kind") == "ui" && !isVtcControlBinPath(directory),
              "MODEL_SCOPE_DENIED", "请选择当前型号下的普通指令目录。");
      const auto prefix = relative.isEmpty() ? QString() : relative + '/';
      const auto manifest = ResourceScope::id(sid, prefix + ".vtc-b-workbook.json");
      const auto rows = directWorkbook(scope.resolveKind(manifest, "command_library"));
      auto names = rows.keys();
      std::sort(names.begin(), names.end());
      for (const auto& name : names) {
        RequestGuard::checkpoint();
        const auto id = ResourceScope::id(sid, prefix + name);
        const auto file = scope.resolveKind(id, "command_library");
        require(QFileInfo(file).path() == directory, "OUTSIDE_REGISTERED_SCOPE", "B 令不在所选目录中。");
        files.append(QJsonObject{{"resourceId", id}});
        index.insert(id, rows.value(name));
      }
    } else {
      files = scope.enumerate({"bin"}, sid, qint64(p.value("deadlineUtcMs").toDouble()), relative, "command_library");
      index = vtcControlMetadata(scope, directory, sid, relative, files);
      registered.apply(files, index);
    }
    int skipped = 0;
    QSet<QString> known;
    for (const auto& item : std::as_const(items)) known.insert(item.toString());
    for (const auto& file : files) {
      const auto id = file.toObject().value("resourceId").toString();
      if (index.value(id).contains("vtcUnindexed")) {
        index.remove(id);
        ++skipped;
        continue;
      }
      if (!known.contains(id)) { items.append(id); known.insert(id); }
      ++count;
    }
    state["items"] = items;
    if (index.isEmpty()) {
      putState(m.id, "bin-workset", state);
    } else {
      // A complete B workbook replaces only B references. Reopening a full VTC
      // catalog must not bring back rows removed in the selected workbook.
      bool incomingWorkbook = true, hasB = false;
      for (auto it = index.cbegin(); it != index.cend(); ++it) {
        incomingWorkbook &= it.value().value("bWorkbook").toBool();
        hasB |= it.value().value("category") == "B令";
      }
      auto db = events_.database();
      const auto previous = binIndex(db, m.id);
      if (hasB) {
        bool activeWorkbook = false;
        for (const auto& v : std::as_const(items))
          if (previous.value(v.toString()).value("bWorkbook").toBool()) { activeWorkbook = true; break; }
        QJsonArray retained;
        for (const auto& v : std::as_const(items)) {
          const auto key = v.toString();
          const auto old = previous.value(key);
          if (incomingWorkbook && !index.contains(key) && old.contains("vtcNode")
              && old.value("sourceCommandId").toString().startsWith("SW_XLSX_MENU_")) continue;
          if (!incomingWorkbook && activeWorkbook && !index.value(key).value("bWorkbook").toBool()
              && index.value(key).value("sourceCommandId").toString().startsWith("SW_XLSX_MENU_")) {
            --count;
            continue;
          }
          retained.append(v);
        }
        state["items"] = retained;
      }
      const bool replaceWorkbook = incomingWorkbook && p.value("replaceWorkbook").toBool()
          && scope.actor.value("kind") == "ui";
      bool cleared = false;
      require(db.transaction(), "STATE_STORE_ERROR", "无法开始 VTC 工作集登记。");
      try {
        if (replaceWorkbook) {
          // An in-place XLSX update may remove rows. Export must not resolve edits
          // for those missing files. Match this exact registered batch and serial,
          // never a display code, another workbook or an ordinary command.
          const auto prefix = relative.isEmpty() ? QString() : relative + '/';
          for (auto old = previous.cbegin(); old != previous.cend(); ++old) {
            RequestGuard::checkpoint();
            if (!old->value("bWorkbook").toBool() || !old->contains("editRevision")) continue;
            const auto serial = bSerial(old.value());
            if (serial.isEmpty()) continue;
            const auto file = prefix + (workbookOnly ? QString() : QStringLiteral("B令/")) + serial.rightJustified(4, '0') + ".bin";
            if (!index.contains(old.key()) && old.key() != ResourceScope::id(sid, file)) continue;
            QSqlQuery remove(db);
            remove.prepare("DELETE FROM tc_state WHERE modelId=? AND key=?");
            remove.addBindValue(m.id);
            remove.addBindValue("bin-edit:" + old.key());
            require(remove.exec(), "STATE_STORE_ERROR", remove.lastError().text());
            cleared = true;
          }
        }
        for (auto it = index.cbegin(); it != index.cend(); ++it) {
          RequestGuard::checkpoint();
          putState(m.id, "bin-meta:" + it.key(), replaceWorkbook ? it.value() : mergedBinding(previous.value(it.key()), it.value()));
        }
        if (cleared) putState(m.id, "bin-edit-version", {{"revision",QUuid::createUuid().toString(QUuid::WithoutBraces)}});
        putState(m.id, "bin-workset", state);
        require(db.commit(), "STATE_STORE_ERROR", "无法保存 VTC 工作集。");
      } catch (...) { db.rollback(); throw; }
    }
    event(scope, "tc.bin.directoryOpened", "OPENED", "目录已建立轻量 BIN 工作集。", {{"count", count}, {"resourceRef", rid}});
    return {{"status", "OK"}, {"openedCount", count}, {"skippedB", files.size() - count - skipped}, {"skippedUnindexed", skipped}, {"payloadsRead", 0}};
  }
  if (method == "tc.bin.workset.remove" && p.contains("folder")) {
    // A tree folder is a display filter (including legacy B aliases). Never
    // resolve, enumerate or modify the path supplied by the client.
    auto folder = p.value("folder").toString().replace('\\', '/');
    const int expected = p.value("expectedCount").toInt();
    require(rid.isEmpty() && expected > 0 && QDir::isAbsolutePath(folder)
        && !folder.split('/').contains("..") && !folder.split('/').contains("."),
        "INVALID_ARGUMENT", "请选择当前已加载的指令目录。");
    if (!folder.endsWith('/')) folder.append('/');
    const auto files = scope.registeredFiles(items, {"bin"}, {}, qint64(p.value("deadlineUtcMs").toDouble()), "command_library");
    auto index = binIndex(events_.database(), m.id);
    registered.apply(files, index);
    QSet<QString> matches, paths, currentIds;
    for (const auto& value : files) {
      RequestGuard::checkpoint();
      const auto row = value.toObject();
      const auto id = row.value("resourceId").toString();
      const auto path = row.value("path").toString();
      currentIds.insert(id);
      if (!matchesFolder(path, index.value(id), folder)) continue;
      matches.insert(id);
      paths.insert(path.toCaseFolded());
    }
    require(matches.size() == expected, "WORKSET_CHANGED", "目录内已加载的指令数量已变化，请刷新后重试。");
    const auto selected = p.value("selectedId").toString();
    bool selectedRemoved = matches.contains(selected);
    QJsonArray retained;
    for (const auto& item : std::as_const(items)) {
      RequestGuard::checkpoint();
      const auto id = item.toString();
      if (matches.contains(id)) continue;
      // A more specific registration can supersede the stored resource id.
      // Remove its aliases too, preserving unrelated and offline references.
      if (!currentIds.contains(id) && paths.contains(openedBin(scope, id).toCaseFolded())) {
        if (id == selected) selectedRemoved = true;
        continue;
      }
      retained.append(item);
    }
    state["items"] = retained;
    putState(m.id, "bin-workset", state);
    return {{"status", "OK"}, {"removedCount", expected}, {"sourceFilesDeleted", false},
            {"selectedRemoved", selectedRemoved}};
  }
  if (method == "tc.bin.workset.remove" || method == "tc.bin.workset.clear") {
    QJsonArray retained;
    if (method.endsWith("remove")) {
      const auto target = scope.resolveKind(rid, "command_library");
      for (const auto& id : std::as_const(items))
        if (id != rid && openedBin(scope, id.toString()).compare(target, Qt::CaseInsensitive) != 0)
          retained.append(id);
    }
    state["items"] = retained; putState(m.id, "bin-workset", state); return {{"status", "OK"}, {"sourceFilesDeleted", false}};
  }
  if (method == "tc.bin.workset.list" || method == "tc.bin.workset.refresh") {
    const SearchMatcher query(p.value("query").toString()); const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(100); require(offset >= 0 && limit > 0 && limit <= 500, "INVALID_ARGUMENT", "BIN 分页参数无效。");
    QJsonArray result; int total = 0;
    auto index = binIndex(events_.database(), m.id);
    const auto files = scope.registeredFiles(items, {"bin"}, p.value("sourceId").toString(),
        qint64(p.value("deadlineUtcMs").toDouble()), "command_library");
    registered.apply(files, index);
    for (const auto& value : files) {
      auto row = value.toObject();
      const auto id = row.take("resourceId").toString();
      const auto info = index.value(id);
      if (!matchesBin(row.value("name").toString(), info, query)) continue;
      if (total++ < offset || result.size() >= limit) continue;
      if (info.contains("editedSize")) row["size"] = info.value("editedSize");
      row.remove("sourceId");
      row.remove("resourceKind");
      row.remove("state");
      result.append(QJsonObject{{"resourceId", id}, {"state", "OPENED"}, {"file", row},
                                {"metadata", withVtcPolicy(row.value("path").toString(), info)}});
    }
    return {{"status", "OK"}, {"items", result}, {"total", total}, {"payloadsRead", 0}, {"nextOffset", offset + limit < total ? QJsonValue(offset + limit) : QJsonValue(QJsonValue::Null)}};
  }
  const auto file = scope.resolve(rid);
  const auto current = registered.lookup(file);
  const auto saved = getState(m.id, "bin-meta:" + rid);
  auto meta = withVtcPolicy(file, current.isEmpty() ? saved : mergedBinding(saved,current));
  const bool edited = meta.contains("editRevision");
  require(!meta.contains("editConflict"), "RESOURCE_CHANGED", "工作集对应的主控索引已变化，请重新导入并核对。");
  auto describeFile = [&]() {
    auto info = fileMetadata(file);
    if (edited) info["size"] = meta.value("editedSize");
    return info;
  };
  auto editBytes = [&]() { return workingBin(m.id,rid,file,meta,65535); };
  // Keep parameter arrays out of BIN indexes and metadata used for dispatch.
  // Only expose a saved recipe for its original bytes and control binding.
  auto attachComposition = [&](QJsonObject& result, const QString& verifiedHash) {
    const auto control = meta.value("vtcControl").toObject();
    if (!vtc::protocol_templates::sceneBinding(control) || meta.contains("vtcControlOverride")) return;
    const auto row = getState(m.id, "scene-snapshot:" + rid);
    const auto sequence = row.value("slots").toArray();
    if ((!row.value("composition").toBool() && sequence.size() <= 1)
        || row.value("commandId") != meta.value("sourceCommandId")
        || row.value("sha256") != meta.value("catalogHash")
        || row.value("unitId").toInt(int(sequence.size())) != control.value("unit_id").toInt(-1)) return;
    const auto hash = verifiedHash.isEmpty()
        ? QString::fromLatin1(QCryptographicHash::hash(editBytes(), QCryptographicHash::Sha256).toHex()) : verifiedHash;
    if (hash != row.value("sha256").toString()) return;
    QJsonObject recipe;
    for (auto key : {"protocolResourceId", "version", "commandId", "slots", "slotNames", "totalLength", "unitId"})
      if (row.contains(key)) recipe[key] = row.value(key);
    result["composition"] = recipe;
  };
  if (method == "tc.bin.metadata.update" || method == "tc.bin.export" || method == "tc.bin.decode")
    requireOrdinaryBin(file, meta);
  QString managedArtifactId;
  for (const auto& artifact : m.catalog.generatedArtifacts()) {
    QString error; const auto managed = m.catalog.binaryContext().resolveReadPath(artifact.resourcePath, artifact.metadata, &error, artifact.resourceSha256);
    if (!managed.isEmpty() && QFileInfo(managed).canonicalFilePath().compare(file, Qt::CaseInsensitive) == 0) { managedArtifactId = artifact.commandId; if (!meta.contains("targetType")) meta["targetType"] = artifact.targetType; if (!meta.contains("payloadSemantics")) meta["payloadSemantics"] = vtc::effectiveBinaryPayloadSemantics(artifact); break; }
  }
  const bool targetStored = meta.contains("targetType");
  if (!targetStored) {
    // A legacy step can have an explicit binding even if its BIN has no stored metadata.
    const bool oldDynamics = method == "tc.bin.metadata.get" && p.value("targetType") == "dynamics";
    meta["targetType"] = oldDynamics ? "dynamics" : "standard";
  }
  if (!meta.contains("payloadSemantics")) meta["payloadSemantics"] = "command_payload";
  if (method == "tc.bin.metadata.update") {
    const auto patch = p.value("metadata").toObject();
    if (patch.contains("targetType")) { const auto target = patch.value("targetType").toString(); require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "目标必须是 standard 或 dynamics。"); meta["targetType"] = target; }
    if (patch.contains("payloadSemantics")) { const auto semantics = patch.value("payloadSemantics").toString(); require(semantics == "command_payload" || semantics == "full_datagram" || semantics == "unknown", "INVALID_PAYLOAD_SEMANTICS", "BIN 内容语义无效。"); meta["payloadSemantics"] = semantics; }
    require(!meta.contains("vtcControl") || meta.value("payloadSemantics") == "command_payload", "INVALID_CONTROL_BINDING",
            "请先在编辑指令中取消主控封装参数，再修改内容语义。");
    if (patch.contains("commandCode") || patch.contains("category") || patch.contains("commandName")) {
      scope.resolveKind(rid, "command_library");
      patchCatalog(meta, patch, rid, file, binIndex(events_.database(), m.id), scope);
    }
    if (managedArtifactId.isEmpty()) {
      putState(m.id, "bin-meta:" + rid, meta);
    } else {
      auto next = m.catalog;
      auto artifact = *next.findBinaryByResourceId(managedArtifactId);
      const auto operationId = QUuid::createUuid().toString(QUuid::WithoutBraces);
      artifact.targetType = meta.value("targetType").toString();
      artifact.metadata["binary_payload_semantics"] = meta.value("payloadSemantics");
      artifact.metadata["vtsuite_edit_id"] = operationId;
      next.upsert(artifact);
      RequestGuard::checkpoint();
      putState(m.id, "bin-metadata-intent", {{"artifactId", managedArtifactId}, {"resourceId", rid},
        {"operationId", operationId}, {"sha256", artifact.resourceSha256}, {"metadata", meta}});
      m.reconcileMetadata = true;
      QString error;
      if (!next.saveMetadata(m.catalogPath, &error)) {
        reconcileMetadata(m); // the old registry is still authoritative
        throw RuntimeError("ARTIFACT_METADATA_SAVE_FAILED", error);
      }
      m.catalog = std::move(next);
      try { reconcileMetadata(m); }
      catch (const RuntimeError& e) {
        throw RuntimeError("ARTIFACT_METADATA_PENDING", "制品已保存，本地索引待恢复。请刷新核对，勿重复生成。",
                           {{"operationId", operationId}, {"reason", e.code}});
      }
    }
  }
  if (method == "tc.bin.verify") {
    const auto hash = edited ? QString::fromLatin1(QCryptographicHash::hash(editBytes(),QCryptographicHash::Sha256).toHex()) : fileVersion(file, 512LL * 1024 * 1024); const auto expected = p.value("expectedVersion").toString(); require(expected.isEmpty() || expected == hash, "RESOURCE_CHANGED", "BIN 字节已变化，旧预览或授权不可继续使用。");
    if ((meta.contains("defaultInterfaceId") || meta.contains("vtcControl")) && meta.contains("catalogHash"))
      require(meta.value("catalogHash") == hash, "RESOURCE_CHANGED", "BIN 内容已变化，请重新生成或另存后再指定接口。");
    if (meta.contains("vtcNode") && meta.contains("catalogHash"))
      require(meta.value("catalogHash") == hash, "RESOURCE_CHANGED", "VTC 主控源包与导入时的索引不一致，请重新核对。");
    meta["lastVerifiedHash"] = hash; meta["lastVerifiedAt"] = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs); putState(m.id, "bin-meta:" + rid, meta);
    event(scope, "tc.bin.verified", "OK", "BIN 实际字节已读取并校验内容身份。", {{"resourceRef", rid}, {"payloadHash", hash}});
    QJsonObject result{{"status", "OK"}, {"resourceId", rid}, {"payloadHash", hash}, {"file", describeFile()}, {"checksumStatus", "UNKNOWN_UNTIL_PROTOCOL_DECODE"}, {"metadata", meta}};
    attachComposition(result, hash);
    return result;
  }
  if (method == "tc.bin.read") {
    const auto expected = p.value("expectedVersion").toString(); if (!expected.isEmpty()) require((edited ? meta.value("catalogHash").toString() : fileVersion(file, 512LL * 1024 * 1024)) == expected, "RESOURCE_CHANGED", "BIN 已变化。");
    const auto offset = qint64(p.value("offset").toDouble()); const int length = p.value("length").toInt(4096); require(offset >= 0 && length > 0 && length <= 16384, "INVALID_RANGE", "BIN 按范围读取长度必须为 1–16384。");
    if (edited) {
      const auto bytes = editBytes();
      require(offset <= bytes.size(), "RESOURCE_READ_FAILED", "偏移超出码字长度。");
      const auto data = bytes.mid(offset,length);
      return {{"status", "OK"}, {"resourceId",rid}, {"hex",vtc::CommandEncoder::hex(data)}, {"offset",double(offset)},
              {"length",data.size()}, {"totalBytes",bytes.size()}, {"file",describeFile()},
              {"nextOffset",offset+data.size()<bytes.size() ? QJsonValue(double(offset+data.size())) : QJsonValue(QJsonValue::Null)}};
    }
    QFile input(file); require(input.open(QIODevice::ReadOnly) && offset <= input.size() && input.seek(offset), "RESOURCE_READ_FAILED", "无法读取 BIN 指定范围。"); const auto data = input.read(length); require(input.error() == QFileDevice::NoError, "RESOURCE_READ_FAILED", input.errorString());
    return {{"status", "OK"}, {"resourceId", rid}, {"hex", vtc::CommandEncoder::hex(data)}, {"offset", double(offset)}, {"length", data.size()}, {"totalBytes", double(input.size())}, {"file", describeFile()}, {"nextOffset", offset + data.size() < input.size() ? QJsonValue(double(offset + data.size())) : QJsonValue(QJsonValue::Null)}};
  }
  if (method == "tc.bin.decode") {
    auto& doc = document(m, scope, p.value("protocolResourceId").toString()); const auto bytes = edited ? editBytes() : readBounded(file, 1024 * 1024);
    if (bytes.startsWith("VTCBIN01")) {
      vtc::CommandSetService sets;sets.configure(&m.catalog,m.catalogPath,m.catalog.binaryContext().binRoot(),m.directory);
      const auto parsed=sets.prepareImport(file);
      require(parsed.failed==0&&!parsed.entries.isEmpty(),"BIN_PARSE_FAILED",parsed.errors.join('\n'));
      const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(100),100);
      QJsonObject result{{"status","OK"},{"resourceId",rid},{"records",QJsonArray{}},{"payloadHash",fileVersion(file)},{"total",parsed.entries.size()},{"offset",offset}};
      RpcPageBudget budget(result);QJsonArray records;
      for(int i=offset;i<parsed.entries.size()&&records.size()<limit;++i){
        const auto& entry=parsed.entries[i];
        const QJsonObject item{{"name",entry.command.name},{"decoded",withProtocolRemarks(vtc::CommandDecoder().decode(entry.command.binaryData,doc.commands).toJson(),doc)}};
        if(!budget.append(records,item))break;
      }
      result["records"]=records;
      result["nextOffset"]=offset<parsed.entries.size()-records.size()?QJsonValue(offset+records.size()):QJsonValue(QJsonValue::Null);
      return result;
    }
    return {{"status", "OK"}, {"resourceId", rid}, {"decoded", withProtocolRemarks(vtc::CommandDecoder().decode(bytes, doc.commands).toJson(), doc)}, {"payloadHash", QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex())}};
  }
  if (method == "tc.bin.export") {
    const auto destination = scope.destination(p.value("sourceId").toString(), p.value("relativePath").toString()); require(!QFileInfo::exists(destination), "RESOURCE_EXISTS", "导出目标已存在，不会覆盖。");
    QFile input(file); require(input.open(QIODevice::ReadOnly), "RESOURCE_READ_FAILED", input.errorString()); QSaveFile out(destination); require(out.open(QIODevice::WriteOnly), "EXPORT_FAILED", out.errorString());
    if (edited) {
      const auto bytes = editBytes();
      require(out.write(bytes)==bytes.size(),"EXPORT_FAILED",out.errorString());
    } else while (!input.atEnd()) { const auto bytes = input.read(1024 * 1024); require(input.error() == QFileDevice::NoError && out.write(bytes) == bytes.size(), "EXPORT_FAILED", "导出读取或写入失败。"); }
    require(out.commit(), "EXPORT_FAILED", out.errorString()); return {{"status", "OK"}, {"resourceId", ResourceScope::id(p.value("sourceId").toString(), p.value("relativePath").toString())}, {"file", fileMetadata(destination)}};
  }
  if (method != "tc.bin.describe" && method != "tc.bin.metadata.get" && method != "tc.bin.metadata.update") throw RuntimeError("METHOD_NOT_FOUND", "未知 BIN API。");
  QJsonObject result{{"status", "OK"}, {"resourceId", rid}, {"state", items.contains(rid) ? "OPENED" : "REGISTERED"},
                     {"file", describeFile()}, {"metadata", meta}};
  if (method == "tc.bin.metadata.get") {
    result["targetStored"] = targetStored;
    attachComposition(result, {});
  }
  if (!managedArtifactId.isEmpty()) result["managedArtifact"] = true;
  return result;
}
QJsonObject TcService::artifact(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  if (method == "tc.artifact.create") { auto q = p; return command("tc.command.generate", q, scope, m); }
  vtc::ArtifactService service(&m.catalog, m.catalogPath);
  if(method=="tc.artifact.list"){
    const auto all=service.list(p.value("filter").toObject());
    const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(1000),1000);
    QJsonObject result{{"status","OK"},{"artifacts",QJsonArray{}},{"total",all.size()},{"offset",offset},{"limit",limit}};
    RpcPageBudget budget(result);QJsonArray artifacts;
    for(int i=offset;i<all.size()&&artifacts.size()<limit;++i)if(!budget.append(artifacts,all[i].toObject()))break;
    result["artifacts"]=artifacts;
    result["nextOffset"]=offset<all.size()-artifacts.size()?QJsonValue(offset+artifacts.size()):QJsonValue(QJsonValue::Null);
    return result;
  }
  const auto id = p.value("artifactId").toString(); const auto* c = m.catalog.findBinaryByResourceId(id); require(c != nullptr, "ARTIFACT_NOT_FOUND", "当前型号中不存在此工程产物。");
  if (method == "tc.artifact.describe") return {{"status", "OK"}, {"artifact", vtc::CommandCatalog::toJson(*c)}};
  QJsonObject metadata; QByteArray bytes; QString error;
  if (method == "tc.artifact.read") {
    const auto offset = qint64(p.value("offset").toDouble()); const int length = p.value("length").toInt(4096); require(offset >= 0 && length > 0 && length <= 16384, "INVALID_RANGE", "产物读取范围无效。");
    require(service.readRange(id, offset, length, &metadata, &bytes, &error), "ARTIFACT_READ_FAILED", error);
    return {{"status", "OK"}, {"artifact", metadata}, {"hex", vtc::CommandEncoder::hex(bytes)}, {"offset", double(offset)}};
  }
  require(c->resourceSize <= 1024 * 1024, "RESOURCE_TOO_LARGE", "产物超过本次操作大小限制。");
  require(service.read(id, &metadata, &bytes, &error, false), "ARTIFACT_VERIFY_FAILED", error);
  if (method == "tc.artifact.verify") return {{"status", "OK"}, {"artifact", metadata}};
  if (method == "tc.artifact.decode" || method == "tc.artifact.readback") { auto& doc = document(m, scope, p.value("protocolResourceId").toString()); return {{"status", "OK"}, {"artifact", metadata}, {"decoded", withProtocolRemarks(vtc::CommandDecoder().decode(bytes, doc.commands, c->metadata).toJson(), doc)}}; }
  if (method == "tc.artifact.export") {
    const auto destination = scope.destination(p.value("sourceId").toString(), p.value("relativePath").toString()); require(!QFileInfo::exists(destination), "RESOURCE_EXISTS", "导出目标已存在。");
    vtc::ArtifactService::BinaryInput input; input.bytes = bytes; input.outputPath = destination; require(service.exportBinaryCopies({input}, &error), "EXPORT_FAILED", error);
    return {{"status", "OK"}, {"resourceId", ResourceScope::id(p.value("sourceId").toString(), p.value("relativePath").toString())}, {"file", fileMetadata(destination)}};
  }
  throw RuntimeError("METHOD_NOT_FOUND", "未知工程产物 API。");
}
}
