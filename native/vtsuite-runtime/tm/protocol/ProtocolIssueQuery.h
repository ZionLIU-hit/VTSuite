#pragma once

#include "RpcPageBudget.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QStringList>

namespace vtsuite {

inline QJsonObject normalizeProtocolIssue(QJsonObject issue)
{
    if (!issue.contains(QStringLiteral("table_index"))
        && issue.contains(QStringLiteral("source_table_index")))
        issue.insert(QStringLiteral("table_index"),
                     issue.value(QStringLiteral("source_table_index")));
    if (!issue.contains(QStringLiteral("row_index"))
        && issue.contains(QStringLiteral("source_row_index")))
        issue.insert(QStringLiteral("row_index"),
                     issue.value(QStringLiteral("source_row_index")));
    if (!issue.contains(QStringLiteral("source_table_index"))
        && issue.contains(QStringLiteral("table_index")))
        issue.insert(QStringLiteral("source_table_index"),
                     issue.value(QStringLiteral("table_index")));
    if (!issue.contains(QStringLiteral("source_row_index"))
        && issue.contains(QStringLiteral("row_index")))
        issue.insert(QStringLiteral("source_row_index"),
                     issue.value(QStringLiteral("row_index")));
    if (!issue.contains(QStringLiteral("sourceTableIndex"))
        && issue.contains(QStringLiteral("table_index")))
        issue.insert(QStringLiteral("sourceTableIndex"),
                     issue.value(QStringLiteral("table_index")));
    if (!issue.contains(QStringLiteral("sourceRowIndex"))
        && issue.contains(QStringLiteral("row_index")))
        issue.insert(QStringLiteral("sourceRowIndex"),
                     issue.value(QStringLiteral("row_index")));
    if (!issue.contains(QStringLiteral("telemetryId"))
        && issue.contains(QStringLiteral("telemetry_id")))
        issue.insert(QStringLiteral("telemetryId"),
                     issue.value(QStringLiteral("telemetry_id")));
    return issue;
}

inline QString protocolIssueSeverity(const QJsonObject& issue)
{
    const QString severity = issue.value(QStringLiteral("severity"))
                                 .toString().toLower();
    if (severity == QStringLiteral("error")) return severity;
    if (severity == QStringLiteral("warning") || severity == QStringLiteral("warn"))
        return QStringLiteral("warning");
    return QStringLiteral("info");
}

inline QJsonArray filterProtocolIssues(const QJsonArray& issues,
                                       const QString& severity,
                                       const QString& query)
{
    const QString needle = query.trimmed().toCaseFolded();
    QJsonArray filtered;
    for (const QJsonValue& value : issues) {
        if (!value.isObject()) continue;
        const QJsonObject issue = normalizeProtocolIssue(value.toObject());
        if (severity != QStringLiteral("all")
            && protocolIssueSeverity(issue) != severity)
            continue;
        if (!needle.isEmpty()) {
            QStringList searchable;
            for (const QString& key : {
                     QStringLiteral("telemetryId"), QStringLiteral("telemetry_id"),
                     QStringLiteral("id"), QStringLiteral("name"),
                     QStringLiteral("field"), QStringLiteral("field_name"),
                     QStringLiteral("fieldName"), QStringLiteral("code"),
                     QStringLiteral("message"), QStringLiteral("text"),
                     QStringLiteral("sourceName"), QStringLiteral("groupName"),
                     QStringLiteral("sourceId"), QStringLiteral("source_id")}) {
                const QJsonValue field = issue.value(key);
                if (field.isString()) searchable.append(field.toString());
            }
            if (!searchable.join(QLatin1Char(' ')).toCaseFolded().contains(needle))
                continue;
        }
        filtered.append(issue);
    }
    return filtered;
}

inline QJsonArray pageProtocolIssues(const QJsonArray& filtered,
                                    int requestedOffset,
                                    int requestedLimit,
                                    QJsonObject* result)
{
    const int offset = qBound(0, requestedOffset, filtered.size());
    const int limit = qBound(1, requestedLimit, 500);
    QJsonArray page;
    RpcPageBudget budget({}, 250 * 1024);
    for (int index = offset; index < filtered.size() && page.size() < limit;
         ++index) {
        if (!budget.append(page, filtered.at(index).toObject())) break;
    }
    if (result) {
        result->insert(QStringLiteral("issueSeverity"),
                       result->value(QStringLiteral("issueSeverity"))
                           .toString(QStringLiteral("all")));
        result->insert(QStringLiteral("issueQuery"),
                       result->value(QStringLiteral("issueQuery")).toString());
        result->insert(QStringLiteral("issueOffset"), offset);
        result->insert(QStringLiteral("issueLimit"), limit);
        result->insert(QStringLiteral("matchedIssueTotal"), filtered.size());
        result->insert(QStringLiteral("issues"), page);
        result->insert(QStringLiteral("nextIssueOffset"),
            offset + page.size() < filtered.size()
                ? QJsonValue(offset + page.size())
                : QJsonValue(QJsonValue::Null));
    }
    return page;
}

inline void validateProtocolIssueQuery(const QString& severity)
{
    require(severity == QStringLiteral("error")
                || severity == QStringLiteral("warning")
                || severity == QStringLiteral("all"),
            "INVALID_ARGUMENT",
            "问题筛选级别必须为 error、warning 或 all。");
}

} // namespace vtsuite
