#pragma once

#include "core/BinSettingsStore.h"
#include "core/BinWorksetStore.h"
#include "core/CommandCore.h"

#include <QHash>
#include <QJsonArray>
#include <QList>
#include <QSet>
#include <QString>
#include <QStringList>

namespace vtc {

enum class CommandSetImportDecision { Unspecified, Replace, Skip, Copy };

struct CommandSetImportEntry {
    QString sourceKey;
    QString sourceFilePath;
    CommandDefinition command;
    CommandSetImportDecision decision{CommandSetImportDecision::Unspecified};
    QString existingId;
    QString existingName;
    bool contentIdentical{false};
    bool existingIsBinary{false};
    bool existingOnDisk{false};
    bool payloadAlreadyPresent{false};
    bool restoredMissingFile{false};
    bool doNotWriteSettings{false};
    bool targetTypeConfigured{false};
};

struct CommandSetImportResult {
    bool ok{false};
    bool cancelled{false};
    bool managedBinLoad{false};
    int imported{0};
    int loaded{0};
    int skipped{0};
    int failed{0};
    int filesProcessed{0};
    QString category;
    QString selectedPath;
    QStringList errors;
    QList<CommandSetImportEntry> entries;
    QJsonArray resources;
};

// The single Core owner of BIN command-set parsing and persistence.  GUI and
// External API callers share this service; neither transport reimplements the
// VTCBIN01 parser or catalog mutation rules.
class CommandSetService final {
public:
    CommandSetService() = default;

    void configure(CommandCatalog *catalog, QString catalogPath,
                   QString binRoot = {}, QString stateDirectory = {});
    CommandSetImportResult prepareImport(const QString &path,
                                       const QString &category = {},
                                       const QStringList &selectedFiles = {}) const;
    bool importCommandSet(const QString &path, const QString &category,
                          bool overwrite, QJsonObject *result,
                          QString *errorCode = nullptr,
                          QString *errorMessage = nullptr);
    bool commitImport(CommandSetImportResult *prepared, bool overwrite,
                      QJsonObject *result, QString *errorCode = nullptr,
                      QString *errorMessage = nullptr);
    CommandSetImportResult prepareManagedBinLoad(const QString &path) const;
    bool commitManagedBinLoad(CommandSetImportResult *prepared,
                              QString *errorCode = nullptr,
                              QString *errorMessage = nullptr);
    bool restoreManagedBinWorkset(QString *errorCode = nullptr,
                                  QString *errorMessage = nullptr,
                                  int *loaded = nullptr);
    bool preserveActiveManagedBinWorkset(CommandCatalog *destination,
                                         int *preserved = nullptr,
                                         QString *errorCode = nullptr,
                                         QString *errorMessage = nullptr) const;
    bool reloadManagedBinWorkset(QString *errorCode = nullptr,
                                 QString *errorMessage = nullptr,
                                 int *loaded = nullptr);
    bool listManagedBinWorkset(QJsonObject *result,
                               QString *errorCode = nullptr,
                               QString *errorMessage = nullptr) const;
    bool removeManagedBinWorksetItems(const QStringList &relativeFiles,
                                      const QString &relativeFolder = {},
                                      QString *errorCode = nullptr,
                                      QString *errorMessage = nullptr,
                                      int *removed = nullptr);
    bool setTargetType(const QString &resourceId, const QString &targetType,
                       QString *errorCode = nullptr,
                       QString *errorMessage = nullptr);
    bool removeTargetSettings(const QStringList &relativePaths,
                              QString *error = nullptr);
    bool clearCurrentManualBinWorkset(QString *errorCode = nullptr,
                                      QString *errorMessage = nullptr);
    QString targetTypeForPath(const QString &relativePath) const;
    QString binSettingsError() const { return binSettingsStore_.loadError(); }
    bool updateMetadata(const QString &resourceId, const QJsonObject &patch,
                        QJsonObject *updated = nullptr,
                        QString *errorCode = nullptr,
                        QString *errorMessage = nullptr);

private:
    static QString normalizedCategory(const QString &category);
    static QJsonObject entryJson(const CommandSetImportEntry &entry);
    CommandSetImportResult prepareManagedBinSelection(const QString &path,
                                                       bool failWhenEmpty) const;
    bool rebuildManagedBinWorkset(const BinWorksetStore &workset,
                                  const QList<CommandSetImportEntry> &targetOverrides,
                                  QString *errorCode, QString *errorMessage,
                                  int *loaded);
    bool loadCurrentBinWorkset(BinWorksetStore *workset,
                               QString *errorCode, QString *errorMessage) const;
    static bool worksetExcludesPath(const BinWorksetStore &workset,
                                    const QString &relativePath);
    QString categoryIndexPath() const;
    bool saveCategoryIndex(QString *error,
                           const QList<CommandDefinition> &additionalCommands = {}) const;

    CommandCatalog *catalog_{};
    QString catalogPath_;
    QString stateDirectory_;
    BinSettingsStore binSettingsStore_;
    BinWorksetStore binWorksetStore_;
};

} // namespace vtc
