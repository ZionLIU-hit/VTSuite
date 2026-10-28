#pragma once

#include "core/CommandCore.h"

#include <QHash>
#include <QList>
#include <QStringList>

namespace vtc {

enum class ProtocolImportSeverity {
    Valid,
    Warning,
    Error,
};

enum class ProtocolImportDecision {
    Add,
    Replace,
    Skip,
    Copy,
};

struct ProtocolImportDiagnostic {
    ProtocolImportSeverity severity{ProtocolImportSeverity::Valid};
    QString code;
    QString message;
    QString commandId;
    QString fieldName;
    QString commandName;
    QString details;
};

struct ProtocolImportCandidate {
    CommandDefinition command;
    QString sourceCommandId;
    QList<ProtocolImportDiagnostic> diagnostics;
    ProtocolImportDecision decision{ProtocolImportDecision::Add};
};

struct ProtocolImportConflict {
    int candidateIndex{-1};
    QString existingId;
    QString existingName;
    QString incomingName;
    bool identical{false};
    ProtocolImportDecision decision{ProtocolImportDecision::Replace};
};

struct ProtocolImportPlan {
    QString sourcePath;
    QString sourceName;
    QString sourceFormat;
    QString providerId;
    // One entry per incoming command. The wrapper keeps the Core decision
    // and per-command diagnostics beside the normalized definition.
    QList<ProtocolImportCandidate> commands;
    // Flat diagnostics are presented by the Core Review UI. Candidate
    // diagnostics remain associated for validation and commit.
    QList<ProtocolImportDiagnostic> diagnostics;
    QList<ProtocolImportConflict> conflicts;

    int validCount() const;
    int warningCount() const;
    int errorCount() const;
    bool hasErrors() const;
};

QString protocolImportSeverityName(ProtocolImportSeverity severity);
QString protocolImportDecisionName(ProtocolImportDecision decision);

ProtocolImportPlan makeProtocolImportPlan(
    const QList<CommandDefinition> &commands,
    const QList<ProtocolImportDiagnostic> &diagnostics = {},
    const QString &sourcePath = {}, const QString &sourceName = {},
    const QString &sourceFormat = {}, const QString &providerId = {});

// Validates and normalizes a provider-created plan without touching the
// catalog. Provider diagnostics are retained verbatim in plan.diagnostics.
ProtocolImportPlan validateProtocolImport(ProtocolImportPlan plan);

// Converts already parsed protocol definitions into the common Core import
// representation.  sourceDiagnostics is keyed by command_id; an empty key is
// treated as a global diagnostic.  Source readers may therefore preserve
// format-specific details without making the Core depend on TreeInfo.
ProtocolImportPlan validateProtocolImport(
    const QList<CommandDefinition> &commands,
    const QHash<QString, QList<ProtocolImportDiagnostic>> &sourceDiagnostics = {});

// Adds ID conflicts and duplicate-name warnings to a validated plan.  It does
// not mutate the catalog and is safe to call during Review.
void detectImportConflicts(const CommandCatalog &catalog, ProtocolImportPlan *plan);

} // namespace vtc
