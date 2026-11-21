#pragma once

#include "core/CommandCore.h"

#include <QJsonObject>
#include <QJsonArray>
#include <QList>

namespace vtc {

// Persists already validated bytes produced by CommandService or a memory
// generator.  It deliberately knows nothing about protocol encoding,
// checksum calculation, symbol parsing, or transport.
class ArtifactService final {
public:
    struct BinaryInput {
        QByteArray bytes;
        QString sourceType;
        QString sourceCommandId;
        QString name;
        QString category;
        bool checksumKnown{false};
        bool checksumValid{false};
        QString sourceProtocolVersion;
        QString createdBy{"manual"};
        int inputIndex{0};
        int physicalIndex{0};
        // Non-encoding provenance retained on the immutable catalog resource.
        QJsonObject metadata;
        // A digest produced by the service that encoded or integrity-checked
        // these exact bytes. Empty keeps ArtifactService's local SHA path.
        QString verifiedContentSha256;
        // When bytes were just read and verified from this managed resource,
        // the same-read proof can be reused during content-addressed lookup.
        QString verifiedResourceId;
        // Optional GUI-selected destination.  Empty keeps the managed
        // artifact directory used by External API calls.
        QString outputPath;
        bool saveInModelCommands{false};
    };

    ArtifactService(CommandCatalog *catalog = nullptr, QString catalogPath = {},
                    QString binRoot = {});

    void configure(CommandCatalog *catalog, QString catalogPath,
                   QString binRoot = {});
    static QString safeBinaryStem(const QString &name, int maximumLength);
    bool createBinary(const QByteArray &bytes, const QString &sourceType,
                     const QString &sourceCommandId, const QString &name,
                     const QString &category, QJsonObject *result,
                     QString *error = nullptr);
    // Creates a group of independent binary resources as one transaction.
    // Files and catalog metadata are rolled back together on failure.
    bool createBinaryBatch(const QList<BinaryInput> &inputs, QJsonArray *results,
                           QString *error = nullptr, QJsonObject *timing = nullptr);
    // Writes ordinary copies of Core preview bytes, without registering or
    // changing resources. Existing managed files/metadata cannot be overwritten.
    bool exportBinaryCopies(const QList<BinaryInput> &inputs, QString *error = nullptr) const;

    // Narrow deterministic fault injection used by transaction regression
    // tests. Production callers never set these values.
    void setFailureInjectionForTesting(QString point, int itemIndex = -1) {
        failurePoint_ = std::move(point);
        failureItemIndex_ = itemIndex;
    }

    // Read-only resource views used by the External API and GUI readback.
    // These methods keep payload resolution and integrity checks in the Core
    // service instead of making adapters open BIN files themselves.
    QJsonObject verifyBatch(const QJsonArray &items) const;
    QJsonArray list(const QJsonObject &filter = {}) const;
    qint64 generation() const;
    bool refreshManifest(QJsonObject *result = nullptr, QString *error = nullptr);
    bool removeUnused(const QString &resourceId, QJsonObject *result = nullptr,
                      QString *error = nullptr);
    bool read(const QString &resourceId, QJsonObject *metadata,
              QByteArray *bytes, QString *error = nullptr,
              bool includeHex = true) const;
    bool readRange(const QString &resourceId, qint64 offset, qint64 length,
                   QJsonObject *metadata, QByteArray *bytes,
                   QString *error = nullptr) const;

private:
    enum class ManifestState { Loaded, Missing, Invalid };
    struct ManifestSnapshot {
        ManifestState state = ManifestState::Missing;
        QJsonObject object;
        QString error;
    };
    ManifestSnapshot manifest() const;
    QJsonArray usagesFor(const QString &resourceId, const QJsonObject &manifest) const;
    QString resolvedPath(const CommandDefinition &command, QString *error = nullptr) const;
    CommandCatalog *catalog_{};
    QString catalogPath_;
    QString failurePoint_;
    int failureItemIndex_{-1};
};

} // namespace vtc
