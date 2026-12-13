#pragma once
#include <QJsonObject>

namespace vtsuite {
class ResourceScope;
// Call only for an automatic recording after both recording workers have stopped.
bool removeEmptyAutomaticRecording(const QString& databasePath);
QJsonObject recoverRecordings(const ResourceScope& scope);
}
