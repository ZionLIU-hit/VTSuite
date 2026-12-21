#pragma once

#include "ResourceScope.h"
#include <QHash>

namespace vtsuite {
class TcService;
class TmService;

class TestSpecifications final {
public:
  TestSpecifications(TcService& tc, TmService& tm, QString operatorSecret);
  QJsonObject call(const QString& method, const QJsonObject& p, const ResourceScope& scope);
  QJsonObject currentPublication(const ResourceScope& scope, const QJsonObject& p);
  QJsonObject publication(const ResourceScope& scope, const QJsonObject& p) const;

private:
  struct Preview {
    QString modelKey;
    qint64 expiresAt;
    QJsonObject value;
    QJsonObject applied;
  };

  QJsonObject import(const QString& method, const QJsonObject& p, const ResourceScope& scope);
  QJsonObject preflight(const QJsonObject& draft, const QJsonObject& p, const ResourceScope& scope);
  QJsonArray commands(const QJsonObject& payload, const QJsonObject& p, const ResourceScope& scope,
                      const QString& physicalPrefix);
  QJsonArray publicationList(const ResourceScope& scope, const QString& id) const;
  QJsonObject saveDraft(QJsonObject proposed, const QString& expectedRevision, const ResourceScope& scope);

  TcService& tc_;
  TmService& tm_;
  QString operatorSecret_;
  QHash<QString, Preview> previews_;
};
}
