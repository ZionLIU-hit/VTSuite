#pragma once

#include <QList>
#include <QString>
#include <QStringList>

namespace vtc {

struct BinWorksetSelection {
    QString type;
    QString path;
};

class BinWorksetStore final {
public:
    bool configure(const QString &filePath, QString *error = nullptr);
    bool load(QString *error = nullptr);
    bool save(QString *error = nullptr);
    bool restore(const BinWorksetStore &snapshot, QString *error = nullptr);

    bool addSelection(const QString &type, const QString &path, QString *error = nullptr);
    bool removeSelection(const QString &type, const QString &path, QString *error = nullptr);
    bool addExclusion(const QString &path, QString *error = nullptr);
    bool removeExclusion(const QString &path, QString *error = nullptr);
    bool containsSelection(const QString &type, const QString &path) const;
    void clear();

    const QList<BinWorksetSelection> &selections() const { return selections_; }
    const QStringList &exclusions() const { return exclusions_; }
    QString filePath() const { return filePath_; }
    QString loadError() const { return loadError_; }

    static bool normalizeSelectionPath(const QString &type, const QString &path,
                                       QString *normalized, QString *error = nullptr);
    static bool normalizeExclusionPath(const QString &path, QString *normalized,
                                       QString *error = nullptr);

private:
    QString filePath_;
    QString loadError_;
    QList<BinWorksetSelection> selections_;
    QStringList exclusions_;
    bool fileExisted_{false};
};

} // namespace vtc
