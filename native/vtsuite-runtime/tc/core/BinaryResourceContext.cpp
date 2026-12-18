#include "core/BinaryResourceContext.h"

#include <QDate>
#include <QFile>
#include <QCryptographicHash>
#include <QDir>
#include <QFileInfo>

namespace vtc {
namespace {

bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

}

void BinaryResourceContext::configure(QString protocolPath, QString binRoot)
{
    protocolPath_ = protocolPath.trimmed().isEmpty()
        ? QString{} : QDir::cleanPath(QFileInfo(protocolPath).absoluteFilePath());
    binRoot_ = binRoot.trimmed().isEmpty()
        ? QString{} : QDir::cleanPath(QFileInfo(binRoot).absoluteFilePath());
}

bool BinaryResourceContext::isConfigured() const
{
    return !binRoot_.isEmpty();
}

QString BinaryResourceContext::normalizedRelative(const QString& path,
                                                   QString* error) const
{
    QString value = QDir::fromNativeSeparators(path.trimmed());
    while (value.startsWith(QLatin1Char('/'))) value.remove(0, 1);
    value = QDir::cleanPath(value);
    if (value.isEmpty() || value == QStringLiteral(".")
        || value == QStringLiteral("..")
        || value.startsWith(QStringLiteral("../"))) {
        fail(error, QStringLiteral("BIN 相对路径无效或超出 bin_root：%1").arg(path));
        return {};
    }
    return value;
}

bool BinaryResourceContext::isLegacyCatalogRelative(const QJsonObject& metadata)
{
    return metadata.value(QLatin1String(PathBaseKey)).toString()
               .compare(QLatin1String(LegacyCatalogBase), Qt::CaseInsensitive) == 0
        || metadata.value(QStringLiteral("legacy_catalog_relative")).toBool(false);
}

QJsonObject BinaryResourceContext::withPathBase(QJsonObject metadata,
                                                const QString& base)
{
    metadata.insert(QLatin1String(PathBaseKey), base);
    metadata.remove(QStringLiteral("legacy_catalog_relative"));
    return metadata;
}

QString BinaryResourceContext::resolveReadPath(const QString& resourcePath,
                                               const QJsonObject& metadata,
                                               QString* error,
                                               const QString& expectedSha256) const
{
    const QString raw = resourcePath.trimmed();
    if (raw.isEmpty()) {
        fail(error, QStringLiteral("BIN 资源路径为空。"));
        return {};
    }
    if (metadata.value(QLatin1String(PathBaseKey)).toString() == QLatin1String(ModelCommandsBase)) {
        const auto target = QDir(modelCommands_).filePath(raw);
        const auto relative = relativeToModelCommands(target, error);
        if (relative.isEmpty() || relative != raw) return {};
        if (QFileInfo(target).isSymLink() || QFileInfo(target).isJunction()) {
            fail(error, QStringLiteral("指令文件或目录不能重定向。"));
            return {};
        }
        // Keep the old artifact ID after a managed flat BIN has been archived.
        // A matching name alone cannot establish identity. Metadata-only callers
        // omit the hash and never trigger file reads during catalog startup.
        if (expectedSha256.size() == 64 && !raw.contains(QLatin1Char('/')) && !QFileInfo::exists(target)) {
            const QDir archive(QDir(modelCommands_).filePath(QStringLiteral("独立指令")));
            const QFileInfo folder(archive.absolutePath());
            if (folder.isDir() && !folder.isSymLink() && !folder.isJunction()) {
                const auto days = archive.entryList(QDir::Dirs | QDir::NoDotAndDotDot | QDir::NoSymLinks, QDir::Name);
                for (const auto& day : days) {
                    const QString candidate = archive.filePath(day + QLatin1Char('/') + raw);
                    if (relativeToModelCommands(candidate).isEmpty()) continue;
                    const QFileInfo file(candidate);
                    if (!file.isFile() || file.isSymLink() || file.isJunction()) continue;
                    QFile input(candidate);
                    QCryptographicHash hash(QCryptographicHash::Sha256);
                    if (input.open(QIODevice::ReadOnly) && hash.addData(&input)
                        && input.error() == QFileDevice::NoError
                        && QString::fromLatin1(hash.result().toHex()).compare(expectedSha256, Qt::CaseInsensitive) == 0)
                        return candidate;
                }
            }
        }
        return target;
    }
    if (QFileInfo(raw).isAbsolute()) {
        if (!isLegacyCatalogRelative(metadata)) {
            fail(error, QStringLiteral(
                "新 BIN Registry 的资源路径必须相对 bin_root：%1").arg(raw));
            return {};
        }
        if (error) error->clear();
        return QDir::cleanPath(QFileInfo(raw).absoluteFilePath());
    }
    if (!isConfigured()) {
        fail(error, QStringLiteral("BIN 根目录尚未绑定。"));
        return {};
    }
    QString relative = normalizedRelative(raw, error);
    if (relative.isEmpty()) return {};
    if (isLegacyCatalogRelative(metadata)) {
        const QString prefix = QStringLiteral("commands/");
        if (relative.startsWith(prefix, Qt::CaseInsensitive))
            relative.remove(0, prefix.size());
    }
    if (error) error->clear();
    return QDir::cleanPath(QDir(binRoot_).filePath(relative));
}

QString BinaryResourceContext::resolveWritePath(const QString& resourcePath,
                                                QString* error) const
{
    if (!isConfigured()) {
        fail(error, QStringLiteral("BIN 根目录尚未绑定。"));
        return {};
    }
    if (QFileInfo(resourcePath).isAbsolute()) {
        if (error) error->clear();
        return QDir::cleanPath(QFileInfo(resourcePath).absoluteFilePath());
    }
    const QString relative = normalizedRelative(resourcePath, error);
    if (relative.isEmpty()) return {};
    if (error) error->clear();
    return QDir::cleanPath(QDir(binRoot_).filePath(relative));
}

bool BinaryResourceContext::validateRegistryPath(const QString& resourcePath,
                                                 QString* error) const
{
    const QString raw = QDir::fromNativeSeparators(resourcePath.trimmed());
    if (raw.isEmpty()) {
        return fail(error, QStringLiteral("BIN Registry 资源路径不能为空。"));
    }
    // Do not let a Windows drive prefix or a root-prefixed path pass through
    // normalizedRelative(), which intentionally strips leading separators for
    // read compatibility.  New Registry data must never encode a machine
    // specific absolute path.
    if (QFileInfo(raw).isAbsolute() || raw.startsWith(QLatin1Char('/'))
        || raw.startsWith(QLatin1Char('\\'))
        || (raw.size() >= 2 && raw.at(1) == QLatin1Char(':'))) {
        return fail(error, QStringLiteral(
            "新 BIN Registry 的资源路径必须相对 bin_root：%1").arg(resourcePath));
    }
    const QString relative = normalizedRelative(raw, error);
    if (relative.isEmpty()) return false;
    const QString resolved = QDir::cleanPath(QDir(binRoot_).filePath(relative));
    const QString roundTrip = QDir::fromNativeSeparators(
        QDir(binRoot_).relativeFilePath(resolved));
    if (roundTrip.isEmpty() || roundTrip == QStringLiteral("..")
        || roundTrip.startsWith(QStringLiteral("../"))) {
        return fail(error, QStringLiteral(
            "BIN Registry 资源路径超出 bin_root：%1").arg(resourcePath));
    }
    if (error) error->clear();
    return true;
}

QString BinaryResourceContext::relativeToBinRoot(const QString& absolutePath,
                                                 QString* error) const
{
    if (!isConfigured()) {
        fail(error, QStringLiteral("BIN 根目录尚未绑定。"));
        return {};
    }
    const QString absolute = QDir::cleanPath(QFileInfo(absolutePath).absoluteFilePath());
    const QString relative = QDir::fromNativeSeparators(
        QDir(binRoot_).relativeFilePath(absolute));
    // On Windows, QDir returns the original absolute path when the source is
    // on another drive.  It must not be accepted as a relative registry path.
    if (QFileInfo(relative).isAbsolute()
        || relative.startsWith(QLatin1Char('/'))
        || relative.startsWith(QLatin1Char('\\'))
        || (relative.size() >= 2 && relative.at(1) == QLatin1Char(':'))) {
        fail(error, QStringLiteral("BIN 文件不在当前 bin_root 内：%1").arg(absolutePath));
        return {};
    }
    return normalizedRelative(relative, error);
}

QString BinaryResourceContext::relativeToModelCommands(const QString& absolutePath, QString* error) const {
    if (!modelCommands_.isEmpty()) {
        const auto relative = QDir::fromNativeSeparators(QDir(modelCommands_).relativeFilePath(absolutePath));
        const auto parent = QFileInfo(relative).path();
        const auto parts = parent.split(QLatin1Char('/'));
        // Existing registry rows use the flat paths. New model archives are dated.
        const bool dated = (parts.size() == 2 || (parts.size() == 3 && parts[2] == QStringLiteral("动力学")))
            && parts[0] == QStringLiteral("独立指令") && parts[1].size() == 10
            && QDate::fromString(parts[1], Qt::ISODate).toString(Qt::ISODate) == parts[1];
        if (!QFileInfo(relative).isAbsolute() && !relative.contains(QLatin1Char(':'))
            && !relative.startsWith(QLatin1Char('/')) && !relative.startsWith(QStringLiteral("../"))
            && QFileInfo(relative).suffix().compare(QStringLiteral("bin"), Qt::CaseInsensitive) == 0
            && (dated || parent == QStringLiteral(".") || parent == QStringLiteral("动力学"))) {
            QDir directory(modelCommands_);
            for (qsizetype i = 0; i <= parts.size(); ++i) {
                if (i) directory.setPath(directory.filePath(parts[i - 1]));
                const QFileInfo info(directory.absolutePath());
                if (info.isSymLink() || info.isJunction()) {
                    fail(error, QStringLiteral("指令目录不能重定向。"));
                    return {};
                }
            }
            if (error) error->clear();
            return relative;
        }
    }
    fail(error, QStringLiteral("BIN 路径不在当前型号的指令目录内。"));
    return {};
}

QString BinaryResourceContext::artifactMetadataDirectory() const
{
    return isConfigured() ? QDir(binRoot_).filePath(QStringLiteral("artifacts")) : QString{};
}

QString BinaryResourceContext::registryPath() const
{
    const QString root = artifactMetadataDirectory();
    return root.isEmpty() ? QString{} : QDir(root).filePath(QStringLiteral("registry.json"));
}

QString BinaryResourceContext::manifestPath() const
{
    const QString root = artifactMetadataDirectory();
    return root.isEmpty() ? QString{} : QDir(root).filePath(QStringLiteral("manifest.json"));
}

QString BinaryResourceContext::trashDirectory() const
{
    return isConfigured() ? QDir(binRoot_).filePath(QStringLiteral(".trash")) : QString{};
}

} // namespace vtc
