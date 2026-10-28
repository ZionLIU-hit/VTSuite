#pragma once

#include <QByteArray>
#include <QHash>
#include <QString>

namespace vtc {

class BinSettingsStore final {
public:
    bool configure(const QString &commandsRoot, QString *error = nullptr);
    bool load(QString *error = nullptr);
    bool save(QString *error = nullptr);
    bool restore(const BinSettingsStore &snapshot, QString *error = nullptr);

    QString resourceId(const QString &relativePath) const;
    bool pathForResourceId(const QString &resourceId, QString *relativePath,
                           QString *error = nullptr) const;
    bool setResourceId(const QString &relativePath, const QString &id, QString *error = nullptr);
    QString targetType(const QString &relativePath) const;
    QString binaryPayloadSemantics(const QString &relativePath) const;
    bool contains(const QString &relativePath) const;
    bool setTargetType(const QString &relativePath, const QString &targetType,
                       QString *error = nullptr);
    bool setBinaryPayloadSemantics(const QString &relativePath, const QString &semantics,
                                   QString *error = nullptr);
    bool move(const QString &oldRelativePath, const QString &newRelativePath,
              QString *error = nullptr);
    bool remove(const QString &relativePath, QString *error = nullptr);

    QString filePath() const { return filePath_; }
    QString loadError() const { return loadError_; }

private:
    struct Entry {
        QString relativePath;
        QString targetType;
        QString binaryPayloadSemantics{QStringLiteral("unknown")};
        QString resourceId;
    };

    static bool normalizeRelativePath(const QString &path, QString *normalized,
                                      QString *error);
    static bool isTargetType(const QString &targetType);
    static bool isBinaryPayloadSemantics(const QString &semantics);
    QByteArray serialize() const;

    QString filePath_;
    QString loadError_;
    bool fileExisted_{false};
    QHash<QString, Entry> entries_;
};

QString defaultBinTargetType(const QString &fileName);

} // namespace vtc
