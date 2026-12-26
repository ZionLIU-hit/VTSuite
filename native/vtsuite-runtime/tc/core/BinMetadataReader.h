#pragma once

#include <QFile>
#include <QJsonDocument>
#include <QJsonObject>

namespace vtc::detail {

// The two stores own missing-file behavior, schema validation and persistence.
inline bool readBinMetadataObject(const QString &path, const QString &invalidMessage,
                                  QJsonObject &root, QString &error) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        error = file.errorString();
        return false;
    }
    const QByteArray bytes = file.readAll();
    if (file.error() != QFileDevice::NoError) {
        error = file.errorString();
        return false;
    }
    QJsonParseError parseError;
    const auto document = QJsonDocument::fromJson(bytes, &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        error = invalidMessage.arg(parseError.error == QJsonParseError::NoError
            ? QStringLiteral("根节点必须是对象。") : parseError.errorString());
        return false;
    }
    root = document.object();
    return true;
}

} // namespace vtc::detail
