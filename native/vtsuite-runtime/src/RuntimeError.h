#pragma once
#include <QJsonObject>
#include <QString>
#include <stdexcept>
namespace vtsuite {
struct RuntimeError : std::runtime_error {
  QString code;
  QString message;
  QJsonObject detail;
  RuntimeError(QString c, QString m, QJsonObject d = {})
    : std::runtime_error(m.toStdString()), code(std::move(c)), message(std::move(m)), detail(std::move(d)) {}
};
inline void require(bool ok, const QString& code, const QString& message) {
  if (!ok) throw RuntimeError(code, message);
}
}
