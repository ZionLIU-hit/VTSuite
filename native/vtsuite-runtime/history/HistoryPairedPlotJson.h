#pragma once

#include "history/HistoryPlotDataReader.h"

#include <QHash>
#include <QJsonObject>
#include <QStringList>

namespace VtmPlot { struct PlotDataSet; }

namespace vtsuite {

struct HistoryPairedTrajectory {
  QString id;
  QString xTelemetryId;
  QString yTelemetryId;
  QString zTelemetryId;
  QString xValueMode = QStringLiteral("decoded");
  QString yValueMode = QStringLiteral("decoded");
  QString zValueMode = QStringLiteral("decoded");
  qint64 toleranceNs = 0;
};

struct HistoryPairedPlotRequest {
  QString plotType;
  QString xTelemetryId;
  QString xValueMode = QStringLiteral("decoded");
  QString panelId;
  QStringList yTelemetryIds;
  QVector<HistoryPairedTrajectory> trajectories;
  QStringList readIds;
  QHash<QString, QString> valueModes;
  qint64 toleranceNs = 0;
  qint64 maximumToleranceNs = 0;
  qint64 viewFromNs = 0;
  qint64 viewToNs = 0;
  qint64 readFromNs = 0;
  qint64 readToNs = 0;
  qint64 queryFromNs = 0;
  qint64 queryToNs = 0;
  int pixelWidth = 1200;
  quint64 requestGeneration = 0;
  bool preserveContinuity = true;
  bool preserveTransitions = false;
  bool interactive = false;
  bool binaryWire = false;
  bool summaryOnly = false;
};

HistoryPairedPlotRequest historyPairedPlotRequest(
    const QJsonObject& parameters,
    const QStringList& queryVariableIds,
    const QStringList& selectedVariableIds,
    qint64 viewFromNs,
    qint64 viewToExclusiveNs,
    qint64 queryFromNs,
    qint64 queryToExclusiveNs,
    int pixelWidth,
    quint64 requestGeneration);

HistoryPlotWindowRequest historyPairedPlotWindow(const HistoryPairedPlotRequest& request);

QJsonObject historyPairedPlotJson(const std::shared_ptr<const HistoryQueryDataHandle>& handle,
                                  const QJsonObject& columns,
                                  const HistoryPairedPlotRequest& request,
                                  const std::atomic_bool& cancel);

} // namespace vtsuite
