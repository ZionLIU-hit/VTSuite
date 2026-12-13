#include "TestService.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"
#include <utility>

namespace vtsuite {
TestService::TestService(std::shared_ptr<TcService> tc, std::shared_ptr<TmService> tm, EventStore& events,
                         const QString& operatorSecret)
  : tc_(std::move(tc)), tm_(std::move(tm)),
    specifications_(*tc_, *tm_, operatorSecret),
    runner_(*tc_, *tm_, events, operatorSecret,
      [this](const ResourceScope& scope, const QJsonObject& p) {
        return specifications_.publication(scope, p);
      },
      [this](const ResourceScope& scope, const QJsonObject& run, const QJsonObject& publication) {
        return records_.archive(scope, run, publication);
      },
      [this](const ResourceScope& scope, const QJsonObject& p) {
        return records_.acknowledge(scope, p);
      }) {}

QJsonObject TestService::call(const QString& method, const QJsonObject& params) {
  const ResourceScope scope(params);
  const bool compiling = method.startsWith("test.import.") || method == "test.spec.preflight" ||
    method == "test.spec.diff" || method == "test.spec.submitReview" ||
    method == "test.publish.review" || method == "test.publish.approve";
  require(!compiling || !runner_.isExecuting(), "TEST_EXECUTION_BUSY",
          "主动执行正在运行。结束后可以导入、预检或发布细则。");
  if (method.startsWith("test.spec.") || method.startsWith("test.import.") || method.startsWith("test.publish."))
    return specifications_.call(method, params, scope);
  if (method.startsWith("test.record.")) return records_.call(method, params, scope);
  return runner_.call(method, params, scope);
}
}
