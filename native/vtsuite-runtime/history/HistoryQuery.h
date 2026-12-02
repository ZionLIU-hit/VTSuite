#pragma once

#include <QJsonArray>
#include <QString>
#include <QStringList>
#include <QtGlobal>

// Minimal receive-time query description shared with the VTM Oracle reader.
// The VTSuite host owns authorization and the in-memory query handle.
struct HistoryQueryRequest {
    QString root;
    QString recordFile;
    QStringList ids;
    qint64 fromNs = 0;
    qint64 toNs = 0;
    qint64 maxSamples = 100000000;
    QString timeBasis = QStringLiteral("receive");
    bool allTelemetry = false;
    bool samplesOnly = false;
    bool useFixedBounds = false;
    QJsonArray fixedBounds;
};
