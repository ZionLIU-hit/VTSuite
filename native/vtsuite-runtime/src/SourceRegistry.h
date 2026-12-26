#pragma once
#include "RuntimeError.h"
#include <QHash>
#include <QJsonArray>
#include <QSet>
#include <QUuid>

namespace vtsuite {
// Owned by one authenticated socket. Never share handles with other runtime
// instances or connections. The RPC worker retains an immutable Qt snapshot.
class SourceRegistry final {
  struct Entry {
    QString revision, ref;
    QJsonObject binding;
    QJsonArray rows;
    QSet<QString> ids;
    QHash<QString, QJsonValue> actors;
  };
  QHash<QString, Entry> tables_;
  static QJsonObject binding(const QJsonObject& p) {
    QJsonObject key;
    for (const auto* name : {"modelId", "rootPath", "workspaceId"}) key.insert(name, p.value(name));
    return key;
  }
public:
  QJsonObject add(const QJsonObject& p) {
    const auto model = p.value("modelId").toString(), revision = p.value("revision").toString();
    if (p.value("bind").toBool()) {
      auto it = tables_.find(model);
      require(it != tables_.end() && !it->ref.isEmpty() && it->revision == revision
        && it->binding == binding(p), "SCOPE_EXPIRED", "来源表已更新。");
      const auto ref = QUuid::createUuid().toString(QUuid::WithoutBraces);
      it->actors.insert(ref, p.value("actor"));
      return {{"status","OK"}, {"count",double(it->rows.size())}, {"sourceRef",ref}};
    }
    const auto offset = p.value("offset").toInteger(-1);
    const auto rows = p.value("rows").toArray();
    require(!model.isEmpty() && revision.size() == 64 && p.value("rows").isArray() && rows.size() <= 1024
      && offset >= 0 && (p.value("last").toBool() || !rows.isEmpty()), "SCOPE_INVALID", "无效的来源登记请求。");
    if (!offset) tables_[model] = Entry{revision, {}, binding(p), {}, {}, {}};
    auto it = tables_.find(model);
    require(it != tables_.end() && it->ref.isEmpty() && it->revision == revision
      && it->binding == binding(p) && it->rows.size() == offset, "SCOPE_EXPIRED", "来源分块已过期或顺序错误。");
    for (const auto& v : rows) {
      const auto row = v.toObject();
      const auto id = row.value("id").toString();
      require(row.value("modelId") == model && !id.isEmpty() && !it->ids.contains(id)
        && !row.value("absolutePath").toString().isEmpty() && (row.value("type") == "file" || row.value("type") == "directory"),
        "MODEL_SCOPE_DENIED", "来源重复、不完整或不属于当前型号。");
      it->ids.insert(id);
      it->rows.append(row);
    }
    if (p.value("last").toBool()) {
      it->ref = QUuid::createUuid().toString(QUuid::WithoutBraces);
      it->actors.insert(it->ref, p.value("actor"));
      it->ids.clear();
    }
    return {{"status","OK"}, {"count",double(it->rows.size())}, {"sourceRef",it->ref}};
  }
  void expand(QJsonObject& params) const {
    auto scope = params.value("scope").toObject();
    if (!scope.contains("sourceRef")) return; // Older hosts use inline sources.
    const auto it = tables_.constFind(params.value("modelId").toString());
    require(it != tables_.cend() && !it->ref.isEmpty() && !scope.contains("sources")
      && it->actors.contains(scope.value("sourceRef").toString())
      && it->actors.value(scope.value("sourceRef").toString()) == scope.value("actor")
      && scope.value("sourceRevision") == it->revision
      && binding(scope) == it->binding, "SCOPE_EXPIRED", "资源授权已失效，请刷新型号库。");
    scope.insert("sources", it->rows);
    params.insert("scope", scope);
  }
};
}
