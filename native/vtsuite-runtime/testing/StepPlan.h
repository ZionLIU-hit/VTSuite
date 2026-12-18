#pragma once

#include <QJsonArray>
#include <QJsonObject>

namespace vtsuite {
// Project the immutable execution plan, never a draft or the current catalog.
// Omit command bytes, parameters, file paths and interface snapshots.
inline QJsonObject monitorStepPlan(const QJsonObject& step, const QJsonArray& compiled) {
  QJsonObject result;
  for (const auto* key : {"step_id", "step_kind", "dispatch", "expectation", "description",
                          "require_manual_confirm", "initial_state", "call_step_id", "establishes_anchor", "target_step_id"})
    if (step.contains(key)) result[key] = step.value(key);
  const auto payload = step.value("payload").toObject();
  if (!result.contains("target_step_id") && payload.contains("target_step_id"))
    result["target_step_id"] = payload.value("target_step_id");
  auto source = payload.value("conditional_branches").toArray();
  if (source.isEmpty()) source = step.value("conditional_branches").toArray();
  QJsonObject names;
  for (qsizetype i = 0; i < source.size(); ++i) {
    const auto branch = source.at(i).toObject();
    const auto id = branch.value("branch_id").toString(QStringLiteral("branch-%1").arg(i + 1));
    names[id] = branch.value("name");
  }
  QJsonArray branches;
  for (const auto& entry : compiled) {
    const auto branch = entry.toObject();
    const auto id = branch.value("branch_id").toString();
    branches.append(QJsonObject{{"branch_id", id}, {"name", names.value(id)},
      {"criteria_group", branch.value("criteria_group")}, {"expectation", branch.value("expectation")}});
  }
  if (!branches.isEmpty()) result["branches"] = branches;
  return result;
}
}
