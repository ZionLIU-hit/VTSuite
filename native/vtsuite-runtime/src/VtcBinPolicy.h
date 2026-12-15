#pragma once
#include "RuntimeError.h"
#include <QDir>
#include <QRegularExpression>

namespace vtsuite {
// The canonical path remains authoritative even if an operator opens a single
// file or registers a nested folder after a model import.
inline bool isVtcControlBinPath(const QString& file) {
  static const QRegularExpression reserved(QStringLiteral("(?:^|/)VTC-SW-[0-9a-f]{12}(?:/|$)"),
                                           QRegularExpression::CaseInsensitiveOption);
  return reserved.match(QDir::fromNativeSeparators(file)).hasMatch();
}

inline void requireOrdinaryBin(const QString& file, const QJsonObject& metadata = {}) {
  require(!isVtcControlBinPath(file) && !metadata.contains("vtcNode"), "VTC_CONTROL_UNSUPPORTED",
          "已登记的主控源包为只读，请保留原文件和索引。");
}
}
