#include "TestService.h"
#include "EventStore.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"
#include <utility>

namespace vtsuite {
TestService::TestService(std::shared_ptr<TcService> tc, std::shared_ptr<TmService> tm, EventStore& events,
                         const QString& operatorSecret, std::shared_ptr<DispatchStop> stop)
  : tc_(std::move(tc)), tm_(std::move(tm)), events_(events),
    specifications_(*tc_, *tm_, operatorSecret),
    runner_(*tc_, *tm_, events, operatorSecret,
      [this](const ResourceScope& scope, const QJsonObject& p) {
        return specifications_.currentPublication(scope, p);
      },
      [this](const ResourceScope& scope, const QJsonObject& run, const QJsonObject& publication) {
        return records_.archive(scope, run, publication);
      },
      [this](const ResourceScope& scope, const QJsonObject& p) {
        return records_.acknowledge(scope, p);
      }) {
  runner_.setDispatchStop(std::move(stop));
  specifications_.setYield([this] { runner_.serviceDue(); });
}

QJsonObject TestService::call(const QString& method, const QJsonObject& params) {
  const ResourceScope scope(params);
  if (method == "test.report.receipt") {
    require(scope.actor.value("kind") == "ui", "OPERATOR_REQUIRED", "报告回执仅支持工作台登记。");
    const auto runs = params.value("runs").toArray();
    const auto path = params.value("path").toString();
    const auto digest = params.value("sha256").toString();
    require(!runs.isEmpty() && path.endsWith(".docx", Qt::CaseInsensitive) && digest.size() == 64,
            "INVALID_ARGUMENT", "报告回执无效。");
    for (const auto& item : runs) {
      const auto run = item.toObject();
      const auto id = run.value("runId").toString();
      require(!id.isEmpty() && id.size() <= 160, "INVALID_ARGUMENT", "报告运行编号无效。");
      events_.append({{"modelId", scope.modelId}, {"runId", id}, {"source", "testing"},
        {"type", "report.exported"}, {"status", "OK"}, {"summary", QStringLiteral("已导出报告 · ") + path},
        {"details", QJsonObject{{"path", path}, {"sha256", digest}, {"append", params.value("append")},
          {"kind", run.value("kind")}, {"evidenceSha256", run.value("evidenceSha256")}}}});
    }
    return {{"status", "OK"}};
  }
  // Imports can affect multiple drafts. Review operations target just one
  // specification, while the runner owns its already frozen publication.
  require(!method.startsWith("test.import.") || !runner_.isExecuting(), "TEST_EXECUTION_BUSY",
          "主动执行正在运行，结束后可以导入细则。");
  const bool reviewing = method == "test.spec.preflight" || method == "test.spec.diff" || method == "test.spec.submitReview" ||
    method == "test.publish.review" || method == "test.publish.approve";
  require(!reviewing || !runner_.isExecuting(scope, params.value("specificationId").toString()), "TEST_EXECUTION_BUSY",
          "该细则正在主动执行，结束后可以送审、预检或发布。其他细则可正常审核。");
  if (method.startsWith("test.spec.") || method.startsWith("test.import.") || method.startsWith("test.publish."))
    return specifications_.call(method, params, scope);
  if (method.startsWith("test.record.")) return records_.call(method, params, scope);
  return runner_.call(method, params, scope);
}
}
