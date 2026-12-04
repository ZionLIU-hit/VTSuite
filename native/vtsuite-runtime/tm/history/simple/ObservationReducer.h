#pragma once

#include "Observation.h"

#include <QVector>
#include <memory>
#include <optional>

namespace VtmHistory::SimplePlot {

enum class ValueMode : quint8 { Raw, Engineering };

struct ContinuityGap {
    qint64 fromNs=0,toNs=0;
    std::optional<qint64> domain;
};

struct Window {
    QString recordingSessionId;
    qint64 fromNs=0,toNs=0;
    int pixelWidth=1;
    ValueMode valueMode=ValueMode::Engineering;
    // State mode always selects the raw integer code. preserveTransitions
    // retains changes in the selected numeric mode (for numeric stair plots)
    // while using the same bounded dense-activity representation.
    bool state=false,preserveTransitions=false;
    bool preserveContinuity=true;
    QVector<ContinuityGap> gaps;
};

// A displayed point refers to a real observation. Dense state summaries keep
// one representative identity plus exact per-pixel activity data; they never
// imply that the database observations were removed or that the state stayed
// constant through the bucket. The session is inherited from Window because
// it is a database identity and is intentionally absent from Observation rows.
struct ReducedPoint {
    QString recordingSessionId;
    Observation observation;
    bool breakBefore=false;
    bool denseStateActivity=false;
    quint64 transitionCount=0;
    Value activityMinimumCode,activityMaximumCode;
    qint64 activityFromNs=0,activityToNs=0;
};

struct Statistics {
    qint64 observationsVisited=0;
    qint64 observationsInWindow=0;
    qint64 outputPoints=0;
    qint64 invalidObservations=0;
    qint64 invalidRuns=0;
    qint64 stateTransitions=0;
    qint64 denseStateBuckets=0;
};

enum class AppendResult : quint8 {
    Accepted,
    OutsideWindow,
    WrongVariable,
    Duplicate,
    IdentityConflict,
    OutOfOrder,
    AlreadyFinished
};

// Streaming, per-variable display reduction. Input must be ordered by
// (timeNs, sequence, logical, ordinal), as supplied by the store visitor.
// Numeric values retain the original typed Value in every representative, so
// UInt64 extrema keep their exact bits. State codes always use raw integer
// Values; up to 8 transitions per pixel are retained as real observations,
// while denser buckets become explicit activity-band points. A numeric stair
// request can set preserveTransitions without forcing raw mode.
class ObservationReducer {
public:
    static constexpr quint64 maxSparseStateTransitionsPerPixel=8;

    ObservationReducer(qint64 variableKey,Window window);
    ~ObservationReducer();
    ObservationReducer(ObservationReducer&&) noexcept;
    ObservationReducer& operator=(ObservationReducer&&) noexcept;
    ObservationReducer(const ObservationReducer&)=delete;
    ObservationReducer& operator=(const ObservationReducer&)=delete;

    AppendResult append(const Observation& observation);
    QVector<ReducedPoint> finish();
    const Statistics& stats()const;
    const Window& window()const;
    qint64 variableKey()const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace VtmHistory::SimplePlot
