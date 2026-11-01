#pragma once

#include <QJsonObject>
#include <QString>

// Native reader for the TMDisplay CRecordDB XML format.  DOCX/XLS imports
// continue to use WordProtocolImportService's Python bridge; this class is
// deliberately synchronous and never starts a child process.
class LegacyXmlProtocolImporter
{
public:
    static bool importFile(const QString& filePath, QJsonObject* draft,
                           QString* error);
    static bool importSatelliteFile(const QString& filePath, QJsonObject* draft,
                                    QString* error);
};
