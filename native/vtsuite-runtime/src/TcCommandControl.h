#pragma once
#include "RuntimeError.h"
#include <QJsonObject>

namespace vtsuite {
// The original catalog binding remains authoritative for provenance, composition
// and import conflict detection. An override is local to the finished command.
inline QJsonObject controlNumbers(const QJsonObject& source) {
  return {{"function_id", source.value("function_id")}, {"interface_id", source.value("interface_id")},
          {"unit_id", source.value("unit_id")}};
}
inline void assignCommandControl(QJsonObject& meta, const QJsonObject& patch) {
  if (!patch.contains("vtcControl")) return;
  const auto value = patch.value("vtcControl");
  const bool indexed = meta.contains("vtcNode");
  const auto key = indexed ? "vtcControlOverride" : "vtcControl";
  if (value.isNull()) { meta.remove(key); return; }
  const auto fields = value.toObject();
  auto valid = [&](const char* name, int maximum) {
    const int n = fields.value(name).toInt(-1);
    return n >= 0 && n <= maximum;
  };
  require(meta.value("targetType") == "standard" && meta.value("payloadSemantics") == "command_payload" &&
          fields.size() == 3 && valid("function_id",65535) && valid("interface_id",65535) && valid("unit_id",255),
          "INVALID_CONTROL_BINDING", "主控封装仅适用于标准指令内容，功能号和接口号应为 0–65535，部件号应为 0–255。");
  if (indexed && fields == controlNumbers(meta.value("vtcControl").toObject())) meta.remove(key);
  else meta[key] = fields;
}
}
