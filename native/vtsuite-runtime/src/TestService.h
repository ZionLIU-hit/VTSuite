#pragma once

#include "testing/TestRecords.h"
#include "testing/TestSpecifications.h"
#include "testing/TestingRunner.h"
#include <memory>

namespace vtsuite {
class EventStore;
class TcService;
class TmService;

class TestService final {
public:
  TestService(std::shared_ptr<TcService> tc, std::shared_ptr<TmService> tm, EventStore& events,
              const QString& operatorSecret, std::shared_ptr<DispatchStop> stop = {});
  QJsonObject call(const QString& method, const QJsonObject& params);

private:
  std::shared_ptr<TcService> tc_;
  std::shared_ptr<TmService> tm_;
  EventStore& events_;
  TestSpecifications specifications_;
  TestRecords records_;
  TestingRunner runner_;
};
}
