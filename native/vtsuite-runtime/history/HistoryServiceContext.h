#pragma once

#include <QString>
#include <QtGlobal>
#include <memory>

class HistoryCurrentProtocol;

namespace vtsuite {

struct HistoryCallContext {
  QString modelId;
  QString cacheDirectory;
  std::shared_ptr<HistoryCurrentProtocol> currentProtocol;
  quint64 protocolGeneration = 0;
};

}
