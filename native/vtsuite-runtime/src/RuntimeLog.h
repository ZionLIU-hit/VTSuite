#pragma once
#include <QFile>
#include <QMutex>
#include <QtGlobal>
namespace vtsuite {
class RuntimeLog final {
public:
  explicit RuntimeLog(const QString& directory, qint64 parentPid = 0);
  ~RuntimeLog();
  void write(const QString& level, const QString& message);
private:
  static RuntimeLog* current_;
  static void message(QtMsgType type, const QMessageLogContext& context, const QString& text);
  QFile file_;
  QMutex mutex_;
  QtMessageHandler previous_{};
};
}
