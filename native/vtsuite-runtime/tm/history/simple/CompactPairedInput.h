#pragma once

#include "Observation.h"
#include "history/HistoryPlotMemory.h"

#include <atomic>
#include <memory>
#include <optional>

namespace VtmHistory {

// Keep the typed bits. Only the selected axis mode is converted to a display
// coordinate; hover resolves the original observation through its identity.
struct CompactPairedNumber {
    quint64 bits=0;
    ValueKind kind=ValueKind::Null;
    double number() const;
};

struct CompactPairedContext {
    QString session;
    Domain domain;
};

struct CompactPairedObservation {
    qint64 timeNs,sequence;
    quint64 rawBits,engineeringBits;
    int logicalFrame,observationOrdinal,context;
    DataQuality quality;
    ValueKind rawKind,engineeringKind;
    CompactPairedNumber raw() const { return {rawBits,rawKind}; }
    CompactPairedNumber engineering() const { return {engineeringBits,engineeringKind}; }
};

struct CompactPairedColumn {
    QString telemetryId;
    qint64 variableKey=0;
    bool state=false;
    QVector<CompactPairedObservation> observations;
};

// Contexts are shared across all columns; each observation.context indexes
// this table's (session, file, source/domain) identity.
struct CompactPairedInput {
    qint64 decodedRows=0;
    qint64 metadataNs=0,contextNs=0;
    qint64 blocksRead=0,payloadBytesRead=0,blockVisitNs=0,decodeAndAppendNs=0;
    QVector<CompactPairedContext> contexts;
    QVector<CompactPairedColumn> columns;
    // Staging remains charged for as long as the aligner retains the input.
    std::shared_ptr<HistoryPlotMemory::Reservation> memoryReservation;
};

// Returns nullopt for row/legacy stores, raw-candidate sources, unsupported
// layouts, or nonnumeric compact rows so the existing full reader can handle
// those cases. The inclusive time bounds match CompactObservationData::ReadRequest.
std::optional<CompactPairedInput> readCompactPairedInput(
    const QJsonObject& manifest,const QStringList& telemetryIds,
    qint64 readFromNs,qint64 readToNs,const std::atomic_bool& cancel);

} // namespace VtmHistory
