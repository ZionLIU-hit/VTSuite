#pragma once

#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QSettings>

inline QString resolveHistoryDatabaseRoot(const QString& requestedRoot,
                                          const QString& configDirectory = {})
{
    const QString explicitRoot = requestedRoot.trimmed();
    if (!explicitRoot.isEmpty())
        return QFileInfo(explicitRoot).absoluteFilePath();

    const QSettings settings(QSettings::defaultFormat(), QSettings::UserScope, QStringLiteral("VTMonitor"), QStringLiteral("VTMonitor_0.3"));
    const QString configuredRoot = settings.value(QStringLiteral("history/root"))
                                       .toString().trimmed();
    if (!configuredRoot.isEmpty())
        return QFileInfo(configuredRoot).absoluteFilePath();

    const QString configRoot = configDirectory.trimmed().isEmpty()
        ? QDir(QCoreApplication::applicationDirPath()).filePath(QStringLiteral("config"))
        : QFileInfo(configDirectory).absoluteFilePath();
    return QFileInfo(QDir(configRoot).filePath(QStringLiteral("database"))).absoluteFilePath();
}
