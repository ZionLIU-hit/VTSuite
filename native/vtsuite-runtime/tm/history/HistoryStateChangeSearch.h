#pragma once

#include "HistoryPlotDataReader.h"
#include <atomic>
#include <memory>
#include <optional>

namespace VtmHistory {

// Moves from one full, typed observation to the next state transition. The
// history-handle overload reads the immutable query membership from its
// persistent observation stores. The PlotDataSet overload is only for a full,
// non-windowed dataset; reduced window data is rejected.
class HistoryStateChangeSearch final {
public:
    enum class Direction { Next, Previous };
    enum class ValueMode { Decoded, Raw };
    enum class Status { Found, Boundary, Exhausted, Continue, Error, Cancelled };

    struct Cursor {
        qint64 timeNs=0;
        qint64 sequence=0;
        int logicalFrame=0;
        std::optional<int> observationOrdinal;
        QString session;
        QString recordFile;
        QString source;
        QString channel;
        QString clockDomain;
        QString timeSegment;
        quint64 segment=0;

        bool valid=false;
    };

    struct Request {
        std::shared_ptr<const HistoryQueryDataHandle> handle;
        QString seriesId;
        QString telemetryId;
        ValueMode valueMode=ValueMode::Decoded;
        QString timeBasis=QStringLiteral("receive");
        Direction direction=Direction::Next;
        Cursor cursor;
        // Previous navigation from a previously found edge skips that edge's
        // own transition and continues to the prior one.
        bool cursorIsStateChange=false;
        // Used only when cursor.valid is false. The nearest observation at or
        // beyond this time becomes the initial baseline for the requested
        // direction; the full query bounds remain fromNs/toNs.
        std::optional<qint64> anchorNs;
        qint64 fromNs=0;
        qint64 toNs=0;
        // Minimum absolute delta between adjacent valid observations. State
        // targets omit it and compare the typed state values directly.
        std::optional<double> threshold;
        quint64 generation=0;
        const std::atomic_bool* cancel=nullptr;
        const std::atomic<quint64>* currentGeneration=nullptr;
        int pageSize=128;
        int maxObservationsPerCall=512;
    };

    struct Diagnostics {
        qint64 observationRowsRead=0;
        qint64 pagesRead=0;
        qint64 sourceReads=0;
        qint64 stateEventBlocksRead=0,stateEventsRead=0;
        qint64 stateFineRollupsRead=0,stateCoarseRollupsRead=0;
        qint64 stateExactObservationBlocksRead=0,stateExactObservationBytesRead=0;
        qint64 stateIndexSqlReadNs=0,stateIndexReaderElapsedNs=0;
        qint64 intervalNs=0;
    };

    class Continuation final {
    public:
        struct Impl;
        Continuation();
        ~Continuation();
        Continuation(const Continuation&)=delete;
        Continuation& operator=(const Continuation&)=delete;

        // Engine-owned bounded state. UI code should pass the continuation
        // back unchanged and must not inspect or modify this pointer.
        std::shared_ptr<Impl> impl_;
    };

    struct Result {
        Status status=Status::Error;
        Cursor cursor;
        bool hasCursor=false;
        std::shared_ptr<Continuation> continuation;
        Diagnostics diagnostics;
        // Display-only values in chronological old -> new order. Search
        // equality uses the typed observation values, never these strings.
        QString oldValueText;
        QString newValueText;
        // Display coordinate only; typed comparisons and exact label text above
        // remain unchanged. This avoids deriving a marker value from enum text.
        std::optional<double> plotValue;
        QString error;
    };

    // Pass the returned continuation back while advancing the same search.
    // After Found or Boundary, its cursor is the newly selected observation.
    static Result advance(const Request& request,
                         std::shared_ptr<Continuation> continuation={});

    // Full in-memory histories can use their original observations directly.
    // This overload rejects data.windowed so a reduced plot can never be used
    // as evidence for an adjacent state transition.
    static Result advance(const Request& request,
                         const VtmPlot::PlotDataSet& fullData,
                         std::shared_ptr<Continuation> continuation={});
};

} // namespace VtmHistory
