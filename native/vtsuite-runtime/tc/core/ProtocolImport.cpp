#include "core/ProtocolImport.h"

#include <QFileInfo>
#include <QHash>
#include <QSet>
#include <utility>

namespace vtc {
namespace {

QString normalizedId(const QString &value) {
    return value.trimmed().toCaseFolded();
}

QJsonObject semanticJson(const CommandDefinition &command) {
    QJsonObject json = CommandCatalog::toJson(command);
    json.remove(QStringLiteral("metadata"));
    json.insert(QStringLiteral("command_id"), normalizedId(command.commandId));
    return json;
}

bool hasError(const ProtocolImportCandidate &candidate) {
    for (const auto &diagnostic : candidate.diagnostics)
        if (diagnostic.severity == ProtocolImportSeverity::Error) return true;
    return false;
}

void appendDiagnostic(ProtocolImportPlan *plan, int candidateIndex,
                      ProtocolImportDiagnostic diagnostic) {
    if (!plan) return;
    if (candidateIndex >= 0 && candidateIndex < plan->commands.size()) {
        const auto &candidate = plan->commands.at(candidateIndex);
        if (diagnostic.commandId.isEmpty()) diagnostic.commandId = candidate.command.commandId;
        if (diagnostic.commandName.isEmpty()) diagnostic.commandName = candidate.command.name;
        plan->commands[candidateIndex].diagnostics.append(diagnostic);
    }
    plan->diagnostics.append(std::move(diagnostic));
}

int findCandidate(const ProtocolImportPlan &plan, const ProtocolImportDiagnostic &diagnostic) {
    const QString wantedId = normalizedId(diagnostic.commandId);
    const QString wantedName = diagnostic.commandName.trimmed().toCaseFolded();
    for (int index = 0; index < plan.commands.size(); ++index) {
        const auto &command = plan.commands.at(index).command;
        if (!wantedId.isEmpty() && normalizedId(command.commandId) == wantedId) return index;
        if (wantedId.isEmpty() && !wantedName.isEmpty()
            && command.name.trimmed().toCaseFolded() == wantedName) return index;
    }
    return -1;
}

} // namespace

int ProtocolImportPlan::validCount() const {
    int count = 0;
    for (const auto &candidate : commands) {
        bool hasWarning = false;
        bool hasCandidateError = false;
        for (const auto &diagnostic : candidate.diagnostics) {
            if (diagnostic.severity == ProtocolImportSeverity::Error) {
                hasCandidateError = true;
                break;
            }
            if (diagnostic.severity == ProtocolImportSeverity::Warning) hasWarning = true;
        }
        if (!hasWarning && !hasCandidateError) ++count;
    }
    return count;
}

int ProtocolImportPlan::warningCount() const {
    int count = 0;
    for (const auto &diagnostic : diagnostics)
        if (diagnostic.severity == ProtocolImportSeverity::Warning) ++count;
    return count;
}

int ProtocolImportPlan::errorCount() const {
    int count = 0;
    for (const auto &diagnostic : diagnostics)
        if (diagnostic.severity == ProtocolImportSeverity::Error) ++count;
    return count;
}

bool ProtocolImportPlan::hasErrors() const {
    return errorCount() > 0;
}

QString protocolImportSeverityName(ProtocolImportSeverity severity) {
    switch (severity) {
    case ProtocolImportSeverity::Valid: return QStringLiteral("VALID");
    case ProtocolImportSeverity::Warning: return QStringLiteral("WARNING");
    case ProtocolImportSeverity::Error: return QStringLiteral("ERROR");
    }
    return QStringLiteral("ERROR");
}

QString protocolImportDecisionName(ProtocolImportDecision decision) {
    switch (decision) {
    case ProtocolImportDecision::Add: return QStringLiteral("ADD");
    case ProtocolImportDecision::Replace: return QStringLiteral("REPLACE");
    case ProtocolImportDecision::Skip: return QStringLiteral("SKIP");
    case ProtocolImportDecision::Copy: return QStringLiteral("COPY");
    }
    return QStringLiteral("SKIP");
}

ProtocolImportPlan makeProtocolImportPlan(
    const QList<CommandDefinition> &commands,
    const QList<ProtocolImportDiagnostic> &diagnostics,
    const QString &sourcePath, const QString &sourceName,
    const QString &sourceFormat, const QString &providerId) {
    ProtocolImportPlan plan;
    plan.sourcePath = sourcePath.trimmed();
    plan.sourceName = sourceName.trimmed();
    if (plan.sourceName.isEmpty() && !plan.sourcePath.isEmpty())
        plan.sourceName = QFileInfo(plan.sourcePath).fileName();
    plan.sourceFormat = sourceFormat.trimmed().toLower();
    if (plan.sourceFormat.isEmpty() && !plan.sourcePath.isEmpty())
        plan.sourceFormat = QFileInfo(plan.sourcePath).suffix().toLower();
    plan.providerId = providerId.trimmed();
    plan.diagnostics = diagnostics;
    plan.commands.reserve(commands.size());
    for (const auto &command : commands)
        plan.commands.append({command, command.commandId, {}, ProtocolImportDecision::Add});
    return plan;
}

ProtocolImportPlan validateProtocolImport(ProtocolImportPlan plan) {
    const auto inputDiagnostics = plan.diagnostics;
    QList<QList<ProtocolImportDiagnostic>> candidateInputDiagnostics;
    candidateInputDiagnostics.reserve(plan.commands.size());
    for (auto &candidate : plan.commands) {
        candidateInputDiagnostics.append(candidate.diagnostics);
        candidate.diagnostics.clear();
        if (candidate.sourceCommandId.isEmpty()) candidate.sourceCommandId = candidate.command.commandId;
        candidate.decision = ProtocolImportDecision::Add;
    }
    plan.diagnostics.clear();

    for (const auto &diagnostic : inputDiagnostics) {
        const int candidateIndex = findCandidate(plan, diagnostic);
        appendDiagnostic(&plan, candidateIndex, diagnostic);
    }
    for (int index = 0; index < candidateInputDiagnostics.size(); ++index)
        for (const auto &diagnostic : candidateInputDiagnostics.at(index))
            appendDiagnostic(&plan, index, diagnostic);

    QHash<QString, int> incomingIds;
    for (int index = 0; index < plan.commands.size(); ++index) {
        auto &candidate = plan.commands[index];
        if (candidate.command.commandId.trimmed().isEmpty()
            || candidate.command.name.trimmed().isEmpty()) {
            appendDiagnostic(&plan, index, {ProtocolImportSeverity::Error,
                                            QStringLiteral("INVALID_FIELD_STRUCTURE"),
                                            QStringLiteral("command_id 和 name 不能为空"), {}, {}});
        } else if (!candidate.command.binaryPassthrough) {
            QString normalizeError;
            CommandDefinition normalized = candidate.command;
            if (!MemoryProtocolTemplate::normalize(&normalized, &normalizeError)) {
                appendDiagnostic(&plan, index, {ProtocolImportSeverity::Error,
                                                QStringLiteral("UNSUPPORTED_REQUIRED_TRANSFORM"),
                                                normalizeError, {}, {}});
            } else {
                candidate.command = normalized;
            }
        }

        const QString key = normalizedId(candidate.command.commandId);
        if (!key.isEmpty() && incomingIds.contains(key)) {
            appendDiagnostic(&plan, index, {ProtocolImportSeverity::Error,
                                            QStringLiteral("DUPLICATE_INCOMING_ID"),
                                            QStringLiteral("导入批次内存在重复 command_id：%1")
                                                .arg(candidate.command.commandId), {}, {}});
        } else if (!key.isEmpty()) {
            incomingIds.insert(key, index);
        }
        if (hasError(candidate)) candidate.decision = ProtocolImportDecision::Skip;
    }
    return plan;
}

ProtocolImportPlan validateProtocolImport(
    const QList<CommandDefinition> &commands,
    const QHash<QString, QList<ProtocolImportDiagnostic>> &sourceDiagnostics) {
    QList<ProtocolImportDiagnostic> diagnostics;
    for (auto it = sourceDiagnostics.constBegin(); it != sourceDiagnostics.constEnd(); ++it) {
        for (auto diagnostic : it.value()) {
            if (diagnostic.commandId.isEmpty() && !it.key().trimmed().isEmpty())
                diagnostic.commandId = it.key();
            diagnostics.append(std::move(diagnostic));
        }
    }
    return validateProtocolImport(makeProtocolImportPlan(commands, diagnostics));
}

void detectImportConflicts(const CommandCatalog &catalog, ProtocolImportPlan *plan) {
    if (!plan) return;
    plan->conflicts.clear();
    const auto existingCommands = catalog.commands();
    QHash<QString, const CommandDefinition *> existingById;
    QHash<QString, QString> existingNameToId;
    for (const auto &command : existingCommands) {
        existingById.insert(normalizedId(command.commandId), &command);
        existingNameToId.insert(command.name.trimmed().toCaseFolded(), command.commandId);
    }

    for (int index = 0; index < plan->commands.size(); ++index) {
        auto &candidate = plan->commands[index];
        const QString idKey = normalizedId(candidate.command.commandId);
        const auto *existing = existingById.value(idKey, nullptr);
        if (existing) {
            const bool identical = semanticJson(*existing) == semanticJson(candidate.command);
            plan->conflicts.append({index, existing->commandId, existing->name,
                                    candidate.command.name, identical,
                                    identical ? ProtocolImportDecision::Skip
                                              : ProtocolImportDecision::Replace});
            candidate.decision = identical ? ProtocolImportDecision::Skip
                                            : ProtocolImportDecision::Replace;
            continue;
        }

        const QString nameKey = candidate.command.name.trimmed().toCaseFolded();
        const QString existingNameId = existingNameToId.value(nameKey);
        if (!nameKey.isEmpty() && !existingNameId.isEmpty()) {
            appendDiagnostic(plan, index, {ProtocolImportSeverity::Warning,
                                           QStringLiteral("DUPLICATE_NAME"),
                                           QStringLiteral("名称与现有协议“%1”（%2）相同，但 command_id 不同；仍允许导入")
                                               .arg(candidate.command.name, existingNameId), {}, {}});
        }
    }
}

} // namespace vtc
