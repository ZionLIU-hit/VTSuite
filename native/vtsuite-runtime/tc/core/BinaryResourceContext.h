#pragma once

#include <QJsonObject>
#include <QString>

namespace vtc {

class BinaryResourceContext final {
public:
    static constexpr auto PathBaseKey = "resource_path_base";
    static constexpr auto BinRootBase = "bin_root";
    static constexpr auto ModelCommandsBase = "model_commands";
    static constexpr auto LegacyCatalogBase = "legacy_catalog";

    BinaryResourceContext() = default;
    BinaryResourceContext(QString protocolPath, QString binRoot) {
        configure(std::move(protocolPath), std::move(binRoot));
    }

    void configure(QString protocolPath, QString binRoot);
    bool isConfigured() const;
    QString protocolPath() const { return protocolPath_; }
    QString binRoot() const { return binRoot_; }
    QString modelCommands() const { return modelCommands_; }
    void setModelCommands(QString directory) { modelCommands_ = std::move(directory); }
    QString relativeToModelCommands(const QString& absolutePath, QString* error = nullptr) const;

    QString resolveReadPath(const QString& resourcePath,
                            const QJsonObject& metadata,
                            QString* error = nullptr,
                            const QString& expectedSha256 = {}) const;
    QString resolveWritePath(const QString& resourcePath,
                             QString* error = nullptr) const;
    // Registry entries using the new bin_root model must be safe relative
    // paths.  This is deliberately stricter than resolveWritePath(), which
    // still has to support explicit legacy/export callers.
    bool validateRegistryPath(const QString& resourcePath,
                              QString* error = nullptr) const;
    QString relativeToBinRoot(const QString& absolutePath,
                              QString* error = nullptr) const;

    QString artifactMetadataDirectory() const;
    QString artifactDirectory() const { return artifactMetadataDirectory(); }
    QString registryPath() const;
    QString manifestPath() const;
    QString trashDirectory() const;

    static bool isLegacyCatalogRelative(const QJsonObject& metadata);
    static QJsonObject withPathBase(QJsonObject metadata, const QString& base);

private:
    QString normalizedRelative(const QString& path, QString* error) const;
    QString protocolPath_;
    QString binRoot_;
    QString modelCommands_;
};

} // namespace vtc
