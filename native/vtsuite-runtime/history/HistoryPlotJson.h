#pragma once
#include <QJsonObject>
#include <QHash>
#include <QStringList>
#include <atomic>
#include <optional>
namespace VtmPlot { struct PlotDataSet; }
struct TelemetryPlotSample;
namespace vtsuite {
QJsonObject historyPlotPoint(const TelemetryPlotSample& sample, const QString& id);
QJsonObject historyPlotJson(const VtmPlot::PlotDataSet& data, const QJsonObject& columns,
                            const QStringList& ids, qint64 fromNs, qint64 toNs, int pixelWidth,
                            bool compactViewport = false);
std::optional<QJsonObject> tryIsolatedHistoryViewport(const QJsonObject& manifest, const QJsonObject& columns,
    const QStringList& ids, qint64 fromNs, qint64 toExclusiveNs, int pixelWidth, const std::atomic_bool& cancel,
    bool summaryOnly = false);
QJsonObject historyTimePlotSummary(const VtmPlot::PlotDataSet& data, const QJsonObject& columns,
    const QStringList& ids, qint64 fromNs, qint64 toExclusiveNs, int pixelWidth, const QString& plotType,
    const QHash<QString,qint64>& sourceCounts);
}
