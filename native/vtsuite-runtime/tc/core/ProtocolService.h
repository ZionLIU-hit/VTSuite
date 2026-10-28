#pragma once

#include "core/CommandCore.h"
#include "core/ProtocolImport.h"

#include <QByteArray>
#include <QHash>
#include <QJsonObject>
#include <QList>
#include <QSet>
#include <QStringList>

namespace vtc {

enum class ProtocolImportMode {
    Merge,
    Upsert,
    Replace,
};

// The single business implementation for protocol parsing, validation,
// catalog mutation and export.  GUI and ExternalApiService only translate
// their respective input/output formats to this service.
class ProtocolService final {
public:
    ProtocolService(CommandCatalog *catalog = nullptr, QString catalogPath = {});

    void configure(CommandCatalog *catalog, QString catalogPath);

    bool parse(const QJsonObject &input, QList<CommandDefinition> *commands,
               QStringList *warnings = nullptr, QString *error = nullptr) const;
    bool validate(const QList<CommandDefinition> &commands, bool allowExisting,
                  QString *errorCode = nullptr, QString *errorMessage = nullptr) const;
    bool create(const CommandDefinition &command, QString *errorCode = nullptr,
                QString *errorMessage = nullptr);
    bool update(const QString &originalId, const CommandDefinition &command,
                QString *errorCode = nullptr, QString *errorMessage = nullptr);
    bool importCommands(const QList<CommandDefinition> &imported, ProtocolImportMode mode,
                        QStringList *warnings = nullptr, QString *errorCode = nullptr,
                        QString *errorMessage = nullptr);
    bool commitImportPlan(const ProtocolImportPlan &plan, QStringList *importedIds = nullptr,
                          QStringList *warnings = nullptr, QString *errorCode = nullptr,
                          QString *errorMessage = nullptr);

    bool persist(const QList<CommandDefinition> &commands, QString *error = nullptr);

    bool exportCatalog(const QList<CommandDefinition> &commands, const QString &format,
                       const QString &outputPath, QByteArray *content = nullptr,
                       QString *error = nullptr) const;

    static QString normalizeId(const QString &value);
    static QJsonObject summary(const CommandDefinition &command);

private:
    bool parseCanonicalXml(const QString &path, QList<CommandDefinition> *commands,
                           QString *error) const;
    static QByteArray canonicalXml(const QList<CommandDefinition> &commands);
    static QByteArray legacyXml(const QList<CommandDefinition> &commands);
    static bool writeTextFile(const QString &path, const QByteArray &data, QString *error);

    CommandCatalog *catalog_{};
    QString catalogPath_;
};

} // namespace vtc
