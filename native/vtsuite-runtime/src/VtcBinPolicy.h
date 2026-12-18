#pragma once
#include "RuntimeError.h"
#include <QDir>
#include <QRegularExpression>

namespace vtsuite {
// Search aliases only. Keep canonical VTC ids in the index, RPCs and review bindings.
inline QString vtcSearchAlias(const QString& code, bool compact = false) {
  if (!code.startsWith("SW_") || code.startsWith("SW_XLSX_MENU_")) return {};
  return QStringLiteral("ZLQ_") + (compact && code.size() > 17 ? code.right(8) : code.mid(3));
}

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
