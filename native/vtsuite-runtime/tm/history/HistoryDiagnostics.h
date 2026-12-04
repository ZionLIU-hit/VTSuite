#pragma once
#include <QString>
#include <QJsonObject>
class HistoryDiagnostics {
public:
    // Offline storage/current-protocol query microtest. Never sends network traffic.
    static QJsonObject run(const QString& outputDirectory, int packets=12);
};
