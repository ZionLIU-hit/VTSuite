#pragma once
#include "history/HistoryIndexedResult.h"
#include "history/HistoryQuery.h"

namespace VtmOracle::History {
using Sample = HistoryIndexedResult::TypedSample;
using Visitor = std::function<bool(const Sample&)>;
QString archiveVariableId(const QString& session, const QString& telemetryId);
bool replaceSecondValue(const QJsonObject& previous, const QJsonObject& next);
QJsonArray sessions();
QJsonArray variables(const QString& session);
QJsonArray bounds(const HistoryQueryRequest& request);
QJsonObject manifest(const QString& path);
void verifyDatabase(const QJsonObject& definition);
QJsonObject writeDescriptor(const QString& path, const QJsonObject& definition);
QJsonObject run(const HistoryQueryRequest& request, const QString& path, const std::atomic_bool& cancel,
                const std::function<void(qint64)>& progress = {});
void visit(const QJsonObject& definition, const QStringList& ids, const std::atomic_bool& cancel,
           const Visitor& visitor, std::optional<qint64> from = {}, std::optional<qint64> to = {},
           std::optional<qint64> nearestTarget = {});
void visitPage(const QJsonObject& definition,const QStringList& ids,const std::atomic_bool& cancel,const Visitor& visitor,
               qint64 from,qint64 to,bool descending,int limit,const std::optional<Sample>& exclusiveCursor = {});
void rows(const QJsonObject& definition, bool raw, const std::atomic_bool& cancel,
          const std::function<bool(const QJsonObject&)>& visitor,qint64 skip=0,int limit=0);
QJsonArray samplePage(const QJsonObject& definition,qint64 skip,int limit);
QJsonObject rawPacket(const QString& session, qint64 seq);
QJsonObject rawPacket(const QJsonObject& definition, const QString& session, qint64 seq);
QVector<HistoryIndexedResult::LatestStreamBoundary> boundaries(const QJsonArray& sources, qint64 from, qint64 to,
                                                              const std::atomic_bool& cancel);
}
