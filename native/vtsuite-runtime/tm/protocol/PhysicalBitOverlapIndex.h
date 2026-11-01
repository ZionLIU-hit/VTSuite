#pragma once

#include <QMap>
#include <QString>
#include <QVector>

#include <algorithm>
#include <optional>

// Physical coordinates advance from byte D7 to D0. Keep the first owner of
// each covered segment, rather than merging adjacent telemetry IDs together.
// This lets validation name an actual conflicting telemetry without a scan
// through every preceding definition.
class PhysicalBitOverlapIndex
{
public:
    struct Conflict {
        QString telemetryId;
        qint64 firstBit;
        qint64 endBit;
    };

    std::optional<Conflict> add(qint64 firstBit, qint64 endBit,
                                const QString& telemetryId, int definitionRow)
    {
        std::optional<Conflict> conflict;
        QVector<QPair<qint64, qint64>> uncovered;
        auto next = owners_.upperBound(firstBit);
        if (next != owners_.begin() && std::prev(next)->endBit > firstBit) --next;
        qint64 cursor = firstBit;
        while (next != owners_.end() && next.key() < endBit) {
            if (cursor < next.key()) uncovered.append({cursor, qMin(endBit, next.key())});
            if (!conflict && next->definitionRow != definitionRow)
                conflict = Conflict{next->telemetryId, qMax(firstBit, next.key()),
                                    qMin(endBit, next->endBit)};
            cursor = qMax(cursor, next->endBit);
            if (cursor >= endBit) break;
            ++next;
        }
        if (cursor < endBit) uncovered.append({cursor, endBit});
        for (const auto& range : uncovered)
            owners_.insert(range.first, Owner{range.second, telemetryId, definitionRow});
        return conflict;
    }

    static QString positionText(qint64 firstBit, qint64 endBit)
    {
        const qint64 lastBit = endBit - 1;
        const int first = 7 - static_cast<int>(firstBit % 8);
        const int last = 7 - static_cast<int>(lastBit % 8);
        if (firstBit == lastBit)
            return QStringLiteral("第 %1 字节 D%2").arg(firstBit / 8).arg(first);
        if (firstBit / 8 == lastBit / 8)
            return QStringLiteral("第 %1 字节 D%2～D%3").arg(firstBit / 8).arg(first).arg(last);
        return QStringLiteral("第 %1 字节 D%2～第 %3 字节 D%4")
            .arg(firstBit / 8).arg(first).arg(lastBit / 8).arg(last);
    }

private:
    struct Owner {
        qint64 endBit;
        QString telemetryId;
        int definitionRow;
    };
    QMap<qint64, Owner> owners_;
};
