#include "RuntimeLog.h"
#include "RuntimeError.h"
#include <QCoreApplication>
#include <QDateTime>
#include <QDir>
#include <QMutexLocker>
namespace vtsuite {
RuntimeLog* RuntimeLog::current_ = nullptr;
RuntimeLog::RuntimeLog(const QString& directory, qint64 parentPid) : file_(QDir(directory).filePath("runtime.log")) {
  require(file_.open(QIODevice::WriteOnly | QIODevice::Append), "RUNTIME_LOG_UNAVAILABLE", "无法打开 Runtime 日志。");
  current_ = this; previous_ = qInstallMessageHandler(&RuntimeLog::message);
  write("info", QStringLiteral("Runtime process started. pid=%1 parentPid=%2").arg(QCoreApplication::applicationPid()).arg(parentPid));
}
RuntimeLog::~RuntimeLog() { write("info", QStringLiteral("Runtime process stopped. pid=%1").arg(QCoreApplication::applicationPid())); qInstallMessageHandler(previous_); current_ = nullptr; }
void RuntimeLog::write(const QString& level, const QString& message) {
  QMutexLocker lock(&mutex_); file_.write((QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs) + " [" + level + "] " + message + '\n').toUtf8()); file_.flush();
}
void RuntimeLog::message(QtMsgType type, const QMessageLogContext&, const QString& text) { if (current_) current_->write(type == QtDebugMsg || type == QtInfoMsg ? "info" : type == QtWarningMsg ? "warning" : "error", text); }
}
