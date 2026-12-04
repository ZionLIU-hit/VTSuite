#pragma once

#include "history/HistoryIndexedResult.h"
#include "history/HistoryCacheCoordinator.h"

#include <QBuffer>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QElapsedTimer>
#include <QIODevice>
#include <QPair>
#include <QSqlDatabase>
#include <QSqlError>
#include <QSqlQuery>
#include <QSet>
#include <QTemporaryFile>
#include <QVector>
#include <QUuid>
#include <QtEndian>

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstring>
#include <functional>
#include <limits>
#include <memory>
#include <queue>
#include <stdexcept>
#include <type_traits>
#include <utility>
#include <vector>

// Rebuildable, immutable columnar blocks for complete decoded observations.
// SQLite remains the metadata and completion ledger; ordinary samples live in
// <cacheFile>.columns-v3 only.
namespace HistorySampleStore {
using Sample = HistoryIndexedResult::TypedSample;

struct Block {
    QString file; // absolute path; the UUID filename is the immutable block identity
    QString id;
    qint64 minTime = 0, maxTime = 0;
    qint64 minSequence = 0, maxSequence = 0;
    qint64 count = 0;
    QString version;
    qint64 byteLength = 0;
};

struct WriterTimings {
    // Cumulative nanoseconds over one Writer lifetime. Pass an instance to
    // Writer only when the caller needs a phase breakdown.
    qint64 sortNs = 0;
    qint64 sortedCheckNs = 0;
    qint64 stableSortNs = 0;
    qint64 serializeNs = 0;
    qint64 fileWriteFlushNs = 0;
    qint64 validateNs = 0;
    qint64 validateOpenNs = 0;
    qint64 validateMapNs = 0;
    qint64 validateHeaderNs = 0;
    qint64 validateColumnsNs = 0;
    qint64 validateConstantsNs = 0;
    qint64 validateCloseNs = 0;
    qint64 publishNs = 0;
    qint64 manifestNs = 0;
    qint64 quotaNs = 0;
    qint64 blocks = 0;
    qint64 samples = 0;
    qint64 bytes = 0;
    qint64 alreadySortedBlocks = 0;
};

namespace detail {
constexpr quint32 formatVersion = 3;
constexpr quint32 maximumBlockSamples = 4096;
constexpr qint64 maximumBufferedBytes = 128LL * 1024 * 1024;
constexpr quint32 columnCount = 27;
constexpr quint64 descriptorSize = 24;
constexpr quint64 headerSize = 8 + 4 + 4 + 4 + 4 * 8 + columnCount * descriptorSize;
constexpr char magic[8] = {'V','T','M','H','S','C','3','\0'};
constexpr const char* storeName = "columnar-v3";
enum class ColumnKind : quint32 { Dense = 0, ConstantUtf16 = 1, ConstantBytes = 2 };

struct Descriptor { quint64 offset = 0, length = 0; quint32 kind = quint32(ColumnKind::Dense); };
struct ColumnData { QByteArray bytes; quint32 kind = quint32(ColumnKind::Dense); };
struct Header {
    quint32 version = 0, count = 0, columns = 0;
    qint64 minTime = 0, maxTime = 0, minSequence = 0, maxSequence = 0;
    QVector<Descriptor> descriptors;
};

class ScopedTimer {
public:
    explicit ScopedTimer(qint64* target) : target_(target) {
        if (target_) timer_.start();
    }
    ~ScopedTimer() {
        if (target_) *target_ += timer_.nsecsElapsed();
    }
    ScopedTimer(const ScopedTimer&) = delete;
    ScopedTimer& operator=(const ScopedTimer&) = delete;
private:
    qint64* target_ = nullptr;
    QElapsedTimer timer_;
};

[[noreturn]] inline void fail(const QString& message) {
    throw std::runtime_error(message.toUtf8().constData());
}

inline void checkedExec(QSqlQuery& query, const QString& context) {
    if (!query.exec()) fail(context + QStringLiteral(": ") + query.lastError().text());
}

inline QString sidecarRoot(const QString& cacheFile) {
    return QFileInfo(cacheFile).absoluteFilePath() + QStringLiteral(".columns-v3");
}

inline QString encodedId(const QString& id) {
    return QString::fromLatin1(id.toUtf8().toHex());
}

inline QString relativeBlockPath(const QString& id, const QString& blockId) {
    return encodedId(id) + QLatin1Char('/') + blockId + QStringLiteral(".col");
}

inline QString blockFile(const QString& cacheFile, const QString& id, const QString& blockId) {
    return QDir(sidecarRoot(cacheFile)).filePath(relativeBlockPath(id, blockId));
}

template<typename T>
inline void appendBigEndian(QByteArray& output, T value) {
    using U = std::make_unsigned_t<T>;
    const U encoded = qToBigEndian<U>(static_cast<U>(value));
    output.append(reinterpret_cast<const char*>(&encoded), qsizetype(sizeof(U)));
}
template<typename T>
inline void writeBigEndianAt(char* output,qsizetype index,T value) {
    using U=std::make_unsigned_t<T>;
    qToBigEndian<U>(static_cast<U>(value),output+index*qsizetype(sizeof(U)));
}

inline qint64 readI64(const uchar* data) { return qFromBigEndian<qint64>(data); }
inline quint64 readU64(const uchar* data) { return qFromBigEndian<quint64>(data); }
inline qint32 readI32(const uchar* data) { return qFromBigEndian<qint32>(data); }
inline quint32 readU32(const uchar* data) { return qFromBigEndian<quint32>(data); }
inline quint16 readU16(const uchar* data) { return qFromBigEndian<quint16>(data); }

inline QByteArray encodeUtf16(const QString& text) {
    QVector<quint16> encoded(text.size());
    const auto* units=text.utf16();
    if(!text.isEmpty())qToBigEndian<quint16>(units,text.size(),encoded.data());
    return QByteArray(reinterpret_cast<const char*>(encoded.constData()),encoded.size()*qsizetype(sizeof(quint16)));
}

inline QString decodeUtf16(const uchar* pool,quint64 byteLength) {
    if((byteLength&1)||byteLength/2>quint64(std::numeric_limits<int>::max()))
        fail(QStringLiteral("列式UTF-16字符串边界无效。"));
    QVector<ushort> decoded(int(byteLength/2));
    if(!decoded.isEmpty())qFromBigEndian<quint16>(pool,decoded.size(),decoded.data());
    return QString::fromUtf16(decoded.constData(),decoded.size());
}

template<typename Getter>
inline ColumnData stringColumn(const QVector<Sample>& samples,Getter value) {
    bool constant=true;
    const QString& first=value(samples.front());
    for(qsizetype i=1;i<samples.size();++i)if(value(samples[i])!=first){constant=false;break;}
    if(constant)return {encodeUtf16(first),quint32(ColumnKind::ConstantUtf16)};
    QByteArray offsets, pool;
    offsets.reserve((samples.size() + 1) * 8);
    appendBigEndian(offsets, quint64(0));
    for (const auto& sample : samples) {
        const auto& text = value(sample);
        pool.append(encodeUtf16(text));
        appendBigEndian(offsets, quint64(pool.size()));
    }
    offsets.append(pool);
    return {std::move(offsets),quint32(ColumnKind::Dense)};
}

inline ColumnData bytesColumn(const QVector<Sample>& samples) {
    bool constant=true;
    const QByteArray& first=samples.front().sourceBytes;
    for(qsizetype i=1;i<samples.size();++i)if(samples[i].sourceBytes!=first){constant=false;break;}
    if(constant)return {first,quint32(ColumnKind::ConstantBytes)};
    QByteArray offsets, pool;
    offsets.reserve((samples.size() + 1) * 8);
    appendBigEndian(offsets, quint64(0));
    for (const auto& sample : samples) {
        pool.append(sample.sourceBytes);
        appendBigEndian(offsets, quint64(pool.size()));
    }
    offsets.append(pool);
    return {std::move(offsets),quint32(ColumnKind::Dense)};
}

inline QByteArray serialize(const QVector<Sample>& samples, Header* resultHeader = nullptr) {
    if (samples.isEmpty() || samples.size() > int(maximumBlockSamples))
        fail(QStringLiteral("列式块样本数量超出格式上限。"));
    QVector<QByteArray> columns(static_cast<int>(columnCount));
    QVector<quint32> kinds(static_cast<int>(columnCount),quint32(ColumnKind::Dense));
    const qsizetype sampleCount=samples.size();
    const qsizetype fixedWidths[17]={8,8,8,8,8,1,4,4,8,1,4,4,1,4,1,1,1};
    char* fixedColumns[17]{};
    for(qsizetype column=0;column<17;++column) {
        columns[int(column)].resize(sampleCount*fixedWidths[column]);
        fixedColumns[column]=columns[int(column)].data();
    }
    qint64 minTime = samples.front().timeNs, maxTime = samples.front().timeNs;
    qint64 minSequence = samples.front().sequence, maxSequence = samples.front().sequence;
    for (qsizetype index=0;index<sampleCount;++index) {
        const auto& sample=samples[index];
        minTime = qMin(minTime, sample.timeNs); maxTime = qMax(maxTime, sample.timeNs);
        minSequence = qMin(minSequence, sample.sequence); maxSequence = qMax(maxSequence, sample.sequence);
        writeBigEndianAt(fixedColumns[0],index,sample.sequence);
        writeBigEndianAt(fixedColumns[1],index,sample.timeNs);
        writeBigEndianAt(fixedColumns[2],index,sample.receiveNs);
        writeBigEndianAt(fixedColumns[3],index,sample.segment);
        writeBigEndianAt(fixedColumns[4],index,sample.productionNs.value_or(0));
        fixedColumns[5][index]=char(sample.productionNs.has_value());
        writeBigEndianAt(fixedColumns[6],index,qint32(sample.logicalFrame));
        writeBigEndianAt(fixedColumns[7],index,qint32(sample.bitWidth));
        quint64 engineeringBits = 0;
        static_assert(sizeof(engineeringBits) == sizeof(sample.engineeringValue));
        std::memcpy(&engineeringBits, &sample.engineeringValue, sizeof(engineeringBits));
        writeBigEndianAt(fixedColumns[8],index,engineeringBits);
        fixedColumns[9][index]=char(sample.numericValid);
        writeBigEndianAt(fixedColumns[10],index,qint32(sample.quality));
        writeBigEndianAt(fixedColumns[11],index,qint32(sample.runtimeApplicability.value_or(0)));
        fixedColumns[12][index]=char(sample.runtimeApplicability.has_value());
        writeBigEndianAt(fixedColumns[13],index,qint32(sample.runtimeRawBitWidth.value_or(0)));
        fixedColumns[14][index]=char(sample.runtimeRawBitWidth.has_value());
        fixedColumns[15][index]=char(sample.runtimeRawSigned.value_or(false));
        fixedColumns[16][index]=char(sample.runtimeRawSigned.has_value());
    }
    const auto setString=[&](quint32 index,auto getter) {
        auto column=stringColumn(samples,getter);columns[int(index)]=std::move(column.bytes);kinds[int(index)]=column.kind;
    };
    setString(17,[](const Sample& sample) -> const QString& { return sample.enumText; });
    setString(18,[](const Sample& sample) -> const QString& { return sample.rawValue; });
    setString(19,[](const Sample& sample) -> const QString& { return sample.rawHex; });
    setString(20,[](const Sample& sample) -> const QString& { return sample.clockDomain; });
    setString(21,[](const Sample& sample) -> const QString& { return sample.engineeringText; });
    setString(22,[](const Sample& sample) -> const QString& { return sample.session; });
    setString(23,[](const Sample& sample) -> const QString& { return sample.recordFile; });
    setString(24,[](const Sample& sample) -> const QString& { return sample.source; });
    setString(25,[](const Sample& sample) -> const QString& { return sample.channel; });
    auto sourceBytes=bytesColumn(samples);columns[26]=std::move(sourceBytes.bytes);kinds[26]=sourceBytes.kind;

    quint64 total = headerSize;
    QVector<Descriptor> descriptors; descriptors.reserve(int(columnCount));
    for (const auto& column : columns) {
        if (quint64(column.size()) > std::numeric_limits<quint64>::max() - total)
            fail(QStringLiteral("列式块长度溢出。"));
        const int index=descriptors.size();
        descriptors.append({total, quint64(column.size()),kinds[index]}); total += quint64(column.size());
    }
    if (total > quint64(std::numeric_limits<int>::max()))
        fail(QStringLiteral("单个列式块超过 Qt 文件缓冲上限。"));

    QByteArray output; output.reserve(int(total)); output.append(magic, 8);
    appendBigEndian(output, formatVersion); appendBigEndian(output, quint32(samples.size()));
    appendBigEndian(output, columnCount);
    appendBigEndian(output, minTime); appendBigEndian(output, maxTime);
    appendBigEndian(output, minSequence); appendBigEndian(output, maxSequence);
    for (const auto& descriptor : descriptors) {
        appendBigEndian(output, descriptor.offset); appendBigEndian(output, descriptor.length);
        appendBigEndian(output, descriptor.kind);appendBigEndian(output,quint32(0));
    }
    for (const auto& column : columns) output.append(column);
    if (resultHeader) {
        resultHeader->version = formatVersion; resultHeader->count = quint32(samples.size());
        resultHeader->columns = columnCount; resultHeader->minTime = minTime;
        resultHeader->maxTime = maxTime; resultHeader->minSequence = minSequence;
        resultHeader->maxSequence = maxSequence; resultHeader->descriptors = descriptors;
    }
    return output;
}

class BlockView {
public:
    BlockView() = default;
    BlockView(const BlockView&) = delete;
    BlockView& operator=(const BlockView&) = delete;
    ~BlockView() { close(); }

    void close() {
        if (file_ && map_) file_->unmap(map_);
        map_ = nullptr; size_ = 0; header_ = {};
        constantStrings_={};constantSourceBytes_.clear();
        if (ownedFile_) ownedFile_->close();
        ownedFile_.reset();
        file_=nullptr;
    }

    bool open(const QString& path, const Block* expected = nullptr,
        WriterTimings* timings = nullptr) {
        close();
        {
            ScopedTimer timer(timings ? &timings->validateOpenNs : nullptr);
            ownedFile_ = std::make_unique<QFile>(path);
            file_ = ownedFile_.get();
            if (!file_->open(QIODevice::ReadOnly)) return false;
        }
        return openMapped(expected,timings);
    }

    bool open(QFile& alreadyOpenFile, const Block* expected = nullptr,
        WriterTimings* timings = nullptr) {
        close();
        if (!alreadyOpenFile.isOpen() || !(alreadyOpenFile.openMode() & QIODevice::ReadOnly))
            return false;
        file_=&alreadyOpenFile;
        return openMapped(expected,timings);
    }

    quint32 count() const { return header_.count; }
    qint64 timeAt(quint32 index) const {
        if (!map_ || index >= header_.count) fail(QStringLiteral("列式样本索引越界。"));
        return readI64(column(reinterpret_cast<const uchar*>(map_),1)+quint64(index)*8);
    }
    qint64 sequenceAt(quint32 index) const {
        if (!map_ || index >= header_.count) fail(QStringLiteral("列式样本索引越界。"));
        return readI64(column(reinterpret_cast<const uchar*>(map_),0)+quint64(index)*8);
    }
    int logicalAt(quint32 index) const {
        if (!map_ || index >= header_.count) fail(QStringLiteral("列式样本索引越界。"));
        return readI32(column(reinterpret_cast<const uchar*>(map_),6)+quint64(index)*4);
    }
    QString storedSessionAt(quint32 index) const {
        if (!map_ || index >= header_.count) fail(QStringLiteral("列式样本索引越界。"));
        return stringAt(reinterpret_cast<const uchar*>(map_),22,index);
    }

    Sample sampleAt(quint32 index, const QString& id, bool includePayload = true,
        const QString& session = {}) const {
        if (!map_ || index >= header_.count) fail(QStringLiteral("列式样本索引越界。"));
        Sample sample;
        sample.telemetryId = id;
        const auto* base = reinterpret_cast<const uchar*>(map_);
        sample.sequence = readI64(column(base, 0) + quint64(index) * 8);
        sample.timeNs = readI64(column(base, 1) + quint64(index) * 8);
        sample.receiveNs = readI64(column(base, 2) + quint64(index) * 8);
        sample.segment = readI64(column(base, 3) + quint64(index) * 8);
        const auto* production = column(base, 4) + quint64(index) * 8;
        if (column(base, 5)[index]) sample.productionNs = readI64(production);
        sample.logicalFrame = readI32(column(base, 6) + quint64(index) * 4);
        sample.bitWidth = readI32(column(base, 7) + quint64(index) * 4);
        const quint64 engineeringBits = readU64(column(base, 8) + quint64(index) * 8);
        std::memcpy(&sample.engineeringValue, &engineeringBits, sizeof(engineeringBits));
        sample.numericValid = column(base, 9)[index] != 0;
        sample.quality = static_cast<DataQuality>(readI32(column(base, 10) + quint64(index) * 4));
        const auto* applicability = column(base, 11) + quint64(index) * 4;
        if (column(base, 12)[index]) sample.runtimeApplicability = readI32(applicability);
        const auto* rawWidth = column(base, 13) + quint64(index) * 4;
        if (column(base, 14)[index]) sample.runtimeRawBitWidth = readI32(rawWidth);
        if (column(base, 16)[index]) sample.runtimeRawSigned = column(base, 15)[index] != 0;
        sample.clockDomain = stringAt(base, 20, index);
        sample.session = session.isEmpty() ? stringAt(base,22,index) : session;
        sample.source = stringAt(base, 24, index);
        sample.channel = stringAt(base, 25, index);
        if (includePayload) {
            sample.enumText = stringAt(base,17,index);
            sample.rawValue = stringAt(base,18,index);
            sample.rawHex = stringAt(base,19,index);
            sample.engineeringText = stringAt(base,21,index);
            sample.recordFile = stringAt(base,23,index);
            sample.sourceBytes = bytesAt(base,26,index);
        }
        return sample;
    }

    quint32 lowerBoundTime(qint64 timeNs) const {
        quint32 low=0,high=header_.count;
        const auto* times=column(reinterpret_cast<const uchar*>(map_),1);
        while(low<high) {
            const quint32 mid=low+(high-low)/2;
            if(readI64(times+quint64(mid)*8)<timeNs)low=mid+1;else high=mid;
        }
        return low;
    }

private:
    bool openMapped(const Block* expected, WriterTimings* timings) {
        qint64 fileSize = 0;
        {
            ScopedTimer timer(timings ? &timings->validateOpenNs : nullptr);
            if (!file_ || !file_->isOpen()) return false;
            fileSize=file_->size();
        }
        if (fileSize < qint64(headerSize)) return false;
        {
            ScopedTimer timer(timings ? &timings->validateMapNs : nullptr);
            map_ = file_->map(0, fileSize);
        }
        if (!map_) return false;
        size_ = quint64(fileSize);
        bool headerMatches = false;
        {
            ScopedTimer timer(timings ? &timings->validateHeaderNs : nullptr);
            headerMatches = parseHeader();
            if (headerMatches && expected) {
                headerMatches = qint64(header_.count) == expected->count
                    && header_.minTime == expected->minTime && header_.maxTime == expected->maxTime
                    && header_.minSequence == expected->minSequence && header_.maxSequence == expected->maxSequence
                    && expected->version == QString::fromLatin1(storeName);
            }
        }
        if (!headerMatches) return false;
        bool columnsValid = false;
        {
            ScopedTimer timer(timings ? &timings->validateColumnsNs : nullptr);
            columnsValid = validateColumns();
        }
        if (!columnsValid) return false;
        {
            ScopedTimer timer(timings ? &timings->validateConstantsNs : nullptr);
            cacheConstants();
        }
        return true;
    }
    const uchar* column(const uchar* base, quint32 index) const {
        return base + header_.descriptors[int(index)].offset;
    }

    bool parseHeader() {
        if (std::memcmp(map_, magic, 8) != 0) return false;
        const auto* p = reinterpret_cast<const uchar*>(map_ + 8);
        header_.version = readU32(p); p += 4;
        header_.count = readU32(p); p += 4;
        header_.columns = readU32(p); p += 4;
        header_.minTime = readI64(p); p += 8;
        header_.maxTime = readI64(p); p += 8;
        header_.minSequence = readI64(p); p += 8;
        header_.maxSequence = readI64(p); p += 8;
        if (header_.version != formatVersion || header_.columns != columnCount
            || header_.count == 0 || header_.count > maximumBlockSamples
            || quint64(header_.count) > std::numeric_limits<quint64>::max() / 8) return false;
        header_.descriptors.clear(); header_.descriptors.reserve(int(columnCount));
        quint64 expectedOffset = headerSize;
        for (quint32 i = 0; i < columnCount; ++i) {
            const quint64 offset = readU64(p); p += 8;
            const quint64 length = readU64(p); p += 8;
            const quint32 kind = readU32(p); p += 4;
            const quint32 reserved = readU32(p); p += 4;
            if (offset != expectedOffset || length > size_ - qMin(size_, offset)
                || offset > size_ || length > size_ - offset || reserved!=0
                || kind>quint32(ColumnKind::ConstantBytes)) return false;
            header_.descriptors.append({offset, length,kind}); expectedOffset += length;
        }
        if (expectedOffset != size_) return false;
        const quint64 n = header_.count;
        const quint64 fixedLengths[columnCount] = {
            n*8,n*8,n*8,n*8,n*8,n,n*4,n*4,n*8,n,n*4,n*4,n,n*4,n,n,n,
            0,0,0,0,0,0,0,0,0,0
        };
        for (quint32 i = 0; i < 17; ++i)
            if (header_.descriptors[int(i)].length != fixedLengths[i]
                ||header_.descriptors[int(i)].kind!=quint32(ColumnKind::Dense)) return false;
        for (quint32 i = 17; i <= 25; ++i) {
            const auto& descriptor=header_.descriptors[int(i)];
            if (descriptor.kind==quint32(ColumnKind::ConstantUtf16)) {
                if (descriptor.length&1)return false;
            } else if (descriptor.kind==quint32(ColumnKind::Dense)) {
                if (descriptor.length<(n+1)*8)return false;
            } else return false;
        }
        const auto& sourceBytes=header_.descriptors[26];
        if(sourceBytes.kind==quint32(ColumnKind::Dense)) {
            if(sourceBytes.length<(n+1)*8)return false;
        } else if(sourceBytes.kind!=quint32(ColumnKind::ConstantBytes))return false;
        return header_.minTime <= header_.maxTime && header_.minSequence <= header_.maxSequence;
    }

    bool validateOffsets(quint32 columnIndex, bool utf16) const {
        const auto* base = reinterpret_cast<const uchar*>(map_);
        const auto* descriptor = &header_.descriptors[int(columnIndex)];
        const quint64 offsetsBytes = (quint64(header_.count) + 1) * 8;
        const quint64 poolBytes = descriptor->length - offsetsBytes;
        const auto* offsets = column(base, columnIndex);
        quint64 previous = 0;
        for (quint64 i = 0; i <= header_.count; ++i) {
            const quint64 current = readU64(offsets + i * 8);
            if (current < previous || current > poolBytes) return false;
            if (utf16 && ((current & 1) != 0)) return false;
            previous = current;
        }
        return previous == poolBytes;
    }

    bool validateColumns() const {
        const auto* base = reinterpret_cast<const uchar*>(map_);
        for (quint32 i = 17; i <= 25; ++i) {
            const auto kind=header_.descriptors[int(i)].kind;
            if(kind==quint32(ColumnKind::Dense)){if(!validateOffsets(i,true))return false;}
            else if(kind!=quint32(ColumnKind::ConstantUtf16)
                ||(header_.descriptors[int(i)].length&1))return false;
        }
        const auto rawKind=header_.descriptors[26].kind;
        if(rawKind==quint32(ColumnKind::Dense)){if(!validateOffsets(26,false))return false;}
        else if(rawKind!=quint32(ColumnKind::ConstantBytes))return false;
        for (quint32 i = 5; i <= 16; ++i) {
            if (i == 6 || i == 7 || i == 8 || i == 10 || i == 11 || i == 13) continue;
            const auto* values = column(base, i);
            for (quint32 j = 0; j < header_.count; ++j) if (values[j] > 1) return false;
        }
        qint64 minTime = readI64(column(base, 1));
        qint64 maxTime = minTime;
        qint64 minSequence = readI64(column(base, 0));
        qint64 maxSequence = minSequence;
        qint64 previousTime=minTime,previousSequence=minSequence;
        qint32 previousLogical=readI32(column(base,6));
        for (quint32 i = 0; i < header_.count; ++i) {
            const auto time = readI64(column(base, 1) + quint64(i) * 8);
            const auto sequence = readI64(column(base, 0) + quint64(i) * 8);
            const auto logical=readI32(column(base,6)+quint64(i)*4);
            const auto quality = readI32(column(base, 10) + quint64(i) * 4);
            if (quality < int(DataQuality::Invalid) || quality > int(DataQuality::ParseError)) return false;
            if (i>0&&(time<previousTime||(time==previousTime&&(sequence<previousSequence
                ||(sequence==previousSequence&&logical<previousLogical)))))return false;
            previousTime=time;previousSequence=sequence;previousLogical=logical;
            minTime = qMin(minTime, time); maxTime = qMax(maxTime, time);
            minSequence = qMin(minSequence, sequence); maxSequence = qMax(maxSequence, sequence);
        }
        return minTime == header_.minTime && maxTime == header_.maxTime
            && minSequence == header_.minSequence && maxSequence == header_.maxSequence;
    }

    QString stringAt(const uchar* base, quint32 columnIndex, quint32 index) const {
        const auto& descriptor=header_.descriptors[int(columnIndex)];
        const auto* data = column(base, columnIndex);
        if(descriptor.kind==quint32(ColumnKind::ConstantUtf16))return constantStrings_[int(columnIndex)];
        const quint64 begin = readU64(data + quint64(index) * 8);
        const quint64 end = readU64(data + (quint64(index) + 1) * 8);
        const auto* pool = data + (quint64(header_.count) + 1) * 8;
        return decodeUtf16(pool+begin,end-begin);
    }

    QByteArray bytesAt(const uchar* base, quint32 columnIndex, quint32 index) const {
        const auto& descriptor=header_.descriptors[int(columnIndex)];
        const auto* data = column(base, columnIndex);
        if(descriptor.kind==quint32(ColumnKind::ConstantBytes)) {
            return constantSourceBytes_;
        }
        const quint64 begin = readU64(data + quint64(index) * 8);
        const quint64 end = readU64(data + (quint64(index) + 1) * 8);
        const auto* pool = data + (quint64(header_.count) + 1) * 8;
        if (end - begin > quint64(std::numeric_limits<int>::max())) fail(QStringLiteral("列式原始字节过长。"));
        return QByteArray(reinterpret_cast<const char*>(pool + begin), int(end - begin));
    }

    void cacheConstants() {
        const auto* base=reinterpret_cast<const uchar*>(map_);
        for(quint32 i=17;i<=25;++i) {
            const auto& descriptor=header_.descriptors[int(i)];
            if(descriptor.kind==quint32(ColumnKind::ConstantUtf16))
                constantStrings_[int(i)]=decodeUtf16(column(base,i),descriptor.length);
        }
        const auto& bytes=header_.descriptors[26];
        if(bytes.kind==quint32(ColumnKind::ConstantBytes)) {
            if(bytes.length>quint64(std::numeric_limits<int>::max()))fail(QStringLiteral("列式常量原始字节过长。"));
            constantSourceBytes_=QByteArray(reinterpret_cast<const char*>(column(base,26)),int(bytes.length));
        }
    }

    std::unique_ptr<QFile> ownedFile_;
    QFile* file_ = nullptr;
    uchar* map_ = nullptr;
    quint64 size_ = 0;
    Header header_;
    std::array<QString,columnCount> constantStrings_{};
    QByteArray constantSourceBytes_;
};

inline bool sameIdentity(const Sample& left, const Sample& right) {
    return left.sequence == right.sequence && left.logicalFrame == right.logicalFrame
        && left.telemetryId == right.telemetryId && left.session == right.session;
}

inline bool sampleLess(const Sample& left, const Sample& right) {
    if (left.telemetryId != right.telemetryId) return left.telemetryId < right.telemetryId;
    if (left.timeNs != right.timeNs) return left.timeNs < right.timeNs;
    if (left.sequence != right.sequence) return left.sequence < right.sequence;
    return left.logicalFrame < right.logicalFrame;
}

inline bool tableExists(QSqlDatabase& db, const QString& name) {
    QSqlQuery query(db); query.prepare(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"));
    query.addBindValue(name); checkedExec(query, QStringLiteral("检查历史缓存表失败"));
    return query.next();
}

inline bool validateFile(const QString& path, const Block& expected,
    WriterTimings* timings = nullptr) {
    BlockView view;
    const bool valid=view.open(path, &expected,timings);
    {
        ScopedTimer timer(timings ? &timings->validateCloseNs : nullptr);
        view.close();
    }
    return valid;
}

inline bool validateFile(QFile& alreadyOpenFile, const Block& expected,
    WriterTimings* timings = nullptr) {
    BlockView view;
    const bool valid=view.open(alreadyOpenFile,&expected,timings);
    {
        ScopedTimer timer(timings ? &timings->validateCloseNs : nullptr);
        view.close();
    }
    return valid;
}

inline bool expectedPath(const QString& cacheFile, const QString& id,
    const QString& blockId, const QString& relative) {
    const QUuid uuid(blockId);
    return !uuid.isNull() && uuid.toString(QUuid::WithoutBraces)==blockId
        && relative == relativeBlockPath(id, blockId)
        && QFileInfo(blockFile(cacheFile, id, blockId)).absoluteFilePath()
            == QFileInfo(QDir(sidecarRoot(cacheFile)).filePath(relative)).absoluteFilePath();
}

inline QVector<Block> queryBlocks(QSqlDatabase& db, const QString& cacheFile,
    const QString& session, const QStringList& ids, qint64 fromNs, qint64 toNs, qint64 upperSeq) {
    QVector<Block> result;
    if (ids.isEmpty() || fromNs > toNs || !tableExists(db, QStringLiteral("columnar_block"))) return result;
    QSet<QString> selected;for(const auto& id:ids)selected.insert(id);
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT id,block_id,path,format_version,sample_count,min_time_ns,max_time_ns,min_seq,max_seq,byte_length ")
        + QStringLiteral("FROM columnar_block WHERE session=? AND format_version=? AND min_time_ns<=? AND max_time_ns>=? AND min_seq<=? ")
        + QStringLiteral("ORDER BY id,min_time_ns,max_time_ns,min_seq,block_id"));
    query.addBindValue(session); query.addBindValue(formatVersion); query.addBindValue(toNs);
    query.addBindValue(fromNs); query.addBindValue(upperSeq);
    checkedExec(query, QStringLiteral("读取列式块清单失败"));
    while (query.next()) {
        const QString id = query.value(0).toString(); if (!selected.contains(id)) continue;
        const QString blockId = query.value(1).toString();
        const QString relative = query.value(2).toString();
        if (!expectedPath(cacheFile, id, blockId, relative)) continue;
        Block block;
        block.id = id; block.file = blockFile(cacheFile, id, blockId);
        block.version = QString::fromLatin1(storeName);
        block.count = query.value(4).toLongLong(); block.minTime = query.value(5).toLongLong();
        block.maxTime = query.value(6).toLongLong(); block.minSequence = query.value(7).toLongLong();
        block.maxSequence = query.value(8).toLongLong();block.byteLength=query.value(9).toLongLong();
        if (query.value(3).toUInt() != formatVersion || block.count <= 0
            || block.count > maximumBlockSamples || block.minTime > block.maxTime
            || block.minSequence > block.maxSequence || block.byteLength <= qint64(headerSize)) continue;
        result.append(std::move(block));
    }
    return result;
}

inline bool manifestContains(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const Block& block, qint64 upperSeq) {
    if (block.version != QString::fromLatin1(storeName) || block.minSequence > upperSeq) return false;
    QString root=QDir::cleanPath(QFileInfo(sidecarRoot(cacheFile)).absoluteFilePath());root.replace('\\','/');
    QString absolute=QDir::cleanPath(QFileInfo(block.file).absoluteFilePath());absolute.replace('\\','/');
#ifdef Q_OS_WIN
    if (!absolute.startsWith(root+QLatin1Char('/'),Qt::CaseInsensitive)) return false;
#else
    if (!absolute.startsWith(root+QLatin1Char('/'),Qt::CaseSensitive)) return false;
#endif
    const QString fileName = QFileInfo(absolute).fileName();
    if (!fileName.endsWith(QStringLiteral(".col"))) return false;
    const QString blockId = fileName.left(fileName.size() - 4);
    const QString expectedRelative = relativeBlockPath(block.id, blockId);
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT path,sample_count,min_time_ns,max_time_ns,min_seq,max_seq,byte_length,format_version ")
        + QStringLiteral("FROM columnar_block WHERE session=? AND id=? AND block_id=?"));
    query.addBindValue(session); query.addBindValue(block.id); query.addBindValue(blockId);
    checkedExec(query, QStringLiteral("验证列式块清单失败"));
    if (!query.next() || query.value(0).toString() != expectedRelative) return false;
    const QFileInfo info(absolute);
    return query.value(1).toLongLong() == block.count && query.value(2).toLongLong() == block.minTime
        && query.value(3).toLongLong() == block.maxTime && query.value(4).toLongLong() == block.minSequence
        && query.value(5).toLongLong() == block.maxSequence && query.value(6).toLongLong() == info.size()
        && query.value(7).toUInt() == formatVersion;
}

inline void invalidateCoverage(QSqlDatabase& db, const QStringList& ids) {
    if (ids.isEmpty()) return;
    QSqlQuery begin(db); begin.prepare(QStringLiteral("SAVEPOINT history_sample_validate"));
    checkedExec(begin, QStringLiteral("建立列式校验保存点失败"));
    try {
        const bool hasChunkCoverage = tableExists(db,QStringLiteral("chunk_coverage"));
        QSqlQuery removeCoverage(db);
        if (hasChunkCoverage) removeCoverage.prepare(QStringLiteral("DELETE FROM chunk_coverage WHERE id=?"));
        for (const auto& id : ids) {
            if (hasChunkCoverage) {
                removeCoverage.bindValue(0, id); checkedExec(removeCoverage, QStringLiteral("清除列式样本覆盖失败"));
                removeCoverage.finish();
            }
        }
        for (const auto& table : QStringList{QStringLiteral("sample_scope_range"), QStringLiteral("raw_window_range"),
                 QStringLiteral("replay_state_range"), QStringLiteral("replay_state_coverage")}) {
            if (!tableExists(db, table)) continue;
            QSqlQuery clear(db);
            if (!clear.exec(QStringLiteral("DELETE FROM ") + table))
                fail(QStringLiteral("清除列式依赖范围失败: ") + clear.lastError().text());
        }
        QSqlQuery release(db); release.prepare(QStringLiteral("RELEASE SAVEPOINT history_sample_validate"));
        checkedExec(release, QStringLiteral("提交列式校验保存点失败"));
    } catch (...) {
        QSqlQuery rollback(db); rollback.exec(QStringLiteral("ROLLBACK TO SAVEPOINT history_sample_validate"));
        rollback.exec(QStringLiteral("RELEASE SAVEPOINT history_sample_validate"));
        throw;
    }
}

inline qint64 writeBlock(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const QString& id, QVector<Sample> samples, WriterTimings* timings = nullptr) {
    if (samples.isEmpty()) return 0;
    {
        ScopedTimer timer(timings ? &timings->sortNs : nullptr);
        bool sorted = false;
        if (timings) {
            QElapsedTimer phaseTimer;
            phaseTimer.start();
            sorted = std::is_sorted(samples.cbegin(), samples.cend(), sampleLess);
            timings->sortedCheckNs += phaseTimer.nsecsElapsed();
            if (!sorted) {
                phaseTimer.start();
                std::stable_sort(samples.begin(), samples.end(), sampleLess);
                timings->stableSortNs += phaseTimer.nsecsElapsed();
            } else {
                ++timings->alreadySortedBlocks;
            }
        } else {
            sorted = std::is_sorted(samples.cbegin(), samples.cend(), sampleLess);
            if (!sorted) std::stable_sort(samples.begin(), samples.end(), sampleLess);
        }
    }
    Header header;
    QByteArray bytes;
    {
        ScopedTimer timer(timings ? &timings->serializeNs : nullptr);
        bytes = serialize(samples, &header);
    }
    const QString blockId = QUuid::createUuid().toString(QUuid::WithoutBraces);
    const QString root = sidecarRoot(cacheFile);
    const QString idDirectory = QDir(root).filePath(encodedId(id));
    if (!QDir().mkpath(idDirectory)) fail(QStringLiteral("无法创建列式变量目录。"));
    QString temporaryPath;
    bool valid = false;
    QElapsedTimer temporaryDestroyTimer;
    {
        QTemporaryFile temporary(QDir(idDirectory).filePath(QStringLiteral(".tmp-XXXXXX")));
        {
            ScopedTimer timer(timings ? &timings->fileWriteFlushNs : nullptr);
            if (!temporary.open()) fail(QStringLiteral("无法创建列式临时块：") + temporary.errorString());
            temporaryPath=temporary.fileName();
            if (temporary.write(bytes) != bytes.size() || !temporary.flush()) {
                const QString error=temporary.errorString();
                fail(QStringLiteral("写入列式临时块失败：")+error);
            }
            if (!temporary.seek(0))
                fail(QStringLiteral("定位列式临时块以进行完整性校验失败：")+temporary.errorString());
        }
        const Block verification{temporaryPath,id,header.minTime,header.maxTime,header.minSequence,
            header.maxSequence,qint64(header.count),QString::fromLatin1(storeName)};
        {
            ScopedTimer timer(timings ? &timings->validateNs : nullptr);
            valid=validateFile(temporary,verification,timings);
        }
        if (!valid) fail(QStringLiteral("列式临时块完整性校验失败。"));
        {
            ScopedTimer timer(timings ? &timings->fileWriteFlushNs : nullptr);
            temporary.setAutoRemove(false);
            temporary.close();
        }
        if (timings) temporaryDestroyTimer.start();
    }
    if (timings) timings->fileWriteFlushNs+=temporaryDestroyTimer.nsecsElapsed();
    const QString finalPath = blockFile(cacheFile,id,blockId);
    QString renameError;
    bool published = false;
    {
        ScopedTimer timer(timings ? &timings->publishNs : nullptr);
        QFile publisher(temporaryPath);
        published = publisher.rename(finalPath);
        if (!published) renameError = publisher.errorString();
    }
    if (!published) {
        const bool temporaryStillExists=QFileInfo::exists(temporaryPath);
        const bool destinationExists=QFileInfo::exists(finalPath);
        QFile::remove(temporaryPath);
        fail(QStringLiteral("发布列式块失败：%1；临时文件存在=%2，目标已存在=%3；临时=%4，目标=%5")
            .arg(renameError).arg(temporaryStillExists).arg(destinationExists).arg(temporaryPath,finalPath));
    }
    QSqlQuery insert(db);
    bool manifestInserted = false;
    QString manifestError;
    {
        ScopedTimer timer(timings ? &timings->manifestNs : nullptr);
        insert.prepare(QStringLiteral("INSERT INTO columnar_block(session,id,block_id,path,format_version,sample_count,byte_length,min_time_ns,max_time_ns,min_seq,max_seq) ")
            + QStringLiteral("VALUES(?,?,?,?,?,?,?,?,?,?,?)"));
        insert.addBindValue(session); insert.addBindValue(id); insert.addBindValue(blockId);
        insert.addBindValue(relativeBlockPath(id,blockId)); insert.addBindValue(formatVersion);
        insert.addBindValue(header.count); insert.addBindValue(bytes.size()); insert.addBindValue(header.minTime);
        insert.addBindValue(header.maxTime); insert.addBindValue(header.minSequence); insert.addBindValue(header.maxSequence);
        manifestInserted = insert.exec();
        if (!manifestInserted) manifestError = insert.lastError().text();
    }
    if (!manifestInserted) {
        const QString error = manifestError;
        QFile::remove(finalPath);
        fail(QStringLiteral("发布列式块清单失败：") + error);
    }
    if (timings) {
        ++timings->blocks;
        timings->samples += header.count;
        timings->bytes += bytes.size();
    }
    return bytes.size();
}
} // namespace detail

inline void initialize(QSqlDatabase& db, const QString& cacheFile, const QString& session) {
    Q_UNUSED(cacheFile); Q_UNUSED(session);
    QSqlQuery metadata(db);
    metadata.exec(QStringLiteral("CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT)"));
    if (metadata.lastError().isValid()) detail::fail(QStringLiteral("创建样本元数据失败：") + metadata.lastError().text());
    QSqlQuery blocks(db);
    blocks.exec(QStringLiteral("CREATE TABLE IF NOT EXISTS columnar_block(")
        + QStringLiteral("session TEXT NOT NULL,id TEXT NOT NULL,block_id TEXT NOT NULL,path TEXT NOT NULL,")
        + QStringLiteral("format_version INTEGER NOT NULL,sample_count INTEGER NOT NULL,byte_length INTEGER NOT NULL,")
        + QStringLiteral("min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_seq INTEGER NOT NULL,max_seq INTEGER NOT NULL,")
        + QStringLiteral("PRIMARY KEY(session,id,block_id))"));
    if (blocks.lastError().isValid()) detail::fail(QStringLiteral("创建列式块清单失败：") + blocks.lastError().text());
    QSqlQuery index(db); index.exec(QStringLiteral("CREATE INDEX IF NOT EXISTS columnar_block_range ON columnar_block(session,id,min_time_ns,max_time_ns,min_seq)"));
    if (index.lastError().isValid()) detail::fail(QStringLiteral("创建列式块索引失败：") + index.lastError().text());
    QSqlQuery set(db); set.prepare(QStringLiteral("INSERT OR REPLACE INTO metadata(key,value) VALUES('sample_store',?)"));
    set.addBindValue(QString::fromLatin1(detail::storeName)); detail::checkedExec(set, QStringLiteral("设置样本存储格式失败"));
}

inline bool isColumnar(QSqlDatabase& db) {
    if (!detail::tableExists(db, QStringLiteral("metadata"))) return false;
    QSqlQuery query(db); query.prepare(QStringLiteral("SELECT value FROM metadata WHERE key='sample_store'"));
    detail::checkedExec(query, QStringLiteral("读取样本存储格式失败"));
    return query.next() && query.value(0).toString() == QString::fromLatin1(detail::storeName);
}

class Writer {
public:
    Writer(QSqlDatabase& database, QString cacheFile, QString session,
        WriterTimings* timings = nullptr)
        : database_(&database), cacheFile_(std::move(cacheFile)), session_(std::move(session)),
          timings_(timings) {}
    Writer(const Writer&) = delete;
    Writer& operator=(const Writer&) = delete;

    void append(Sample sample) {
        if (!database_ || !database_->isOpen()) detail::fail(QStringLiteral("列式写入数据库不可用。"));
        if (sample.telemetryId.isEmpty()) detail::fail(QStringLiteral("列式样本缺少稳定遥测 ID。"));
        if (sample.session != session_) detail::fail(QStringLiteral("列式样本录制身份与 Writer 不一致。"));
        const qint64 estimate = estimateBytes(sample);
        auto column = samples_.find(sample.telemetryId);
        if ((column != samples_.end() && !column->isEmpty()
                && column->size() >= int(detail::maximumBlockSamples))
            || (bufferedSamples_ > 0 && bufferedBytes_ + estimate > detail::maximumBufferedBytes)) {
            flush();
            column = samples_.end();
        }
        if (column == samples_.end()) column = samples_.insert(sample.telemetryId,QVector<Sample>{});
        column->append(std::move(sample));
        ++bufferedSamples_; bufferedBytes_ += estimate;
        if (column->size() >= int(detail::maximumBlockSamples)
            || bufferedBytes_ >= detail::maximumBufferedBytes) flush();
    }

    // Caller owns the SQLite transaction. Empty flushes do not publish rows.
    void flush() {
        if (samples_.isEmpty()) return;
        if (!database_ || !database_->isOpen()) detail::fail(QStringLiteral("列式写入数据库不可用。"));
        QStringList ids = samples_.keys(); ids.sort(Qt::CaseSensitive);
        const qint64 estimate = qMax<qint64>(4096,bufferedBytes_ + bufferedBytes_/8
            + qint64(ids.size()) * qint64(detail::headerSize + 512));
        ensureDiskReservation(estimate);
        QHash<QString,QVector<Sample>> pending; pending.swap(samples_);
        bufferedBytes_ = 0; bufferedSamples_ = 0;
        for (const auto& id : ids) {
            const qint64 written=detail::writeBlock(*database_,cacheFile_,session_,id,
                std::move(pending[id]),timings_);
            reservedRemaining_-=written;
            if (reservedRemaining_<0) detail::fail(QStringLiteral("列式块超过已预留的磁盘空间。"));
        }
    }

private:
    void ensureDiskReservation(qint64 estimate) {
        detail::ScopedTimer timer(timings_ ? &timings_->quotaNs : nullptr);
        // Reserve in coarse chunks: each resize scans the registered cache
        // family, so a 128 MiB allowance avoids repeating that walk per block.
        constexpr qint64 refillBytes=128LL*1024*1024;
        QString reason;
        if (!diskReservation_) {
            const qint64 requested=qMax(estimate,refillBytes);
            auto reservation=HistoryCacheCoordinator::reserveDisk(requested,cacheFile_,&reason);
            qint64 reserved=requested;
            if (!reservation && requested!=estimate) {
                reservation=HistoryCacheCoordinator::reserveDisk(estimate,cacheFile_,&reason);
                reserved=estimate;
            }
            if (!reservation) detail::fail(reason.isEmpty()
                ? QStringLiteral("无法为列式块预留磁盘空间。") : reason);
            diskReservation_=std::move(reservation);
            reservedRemaining_=reserved;
            if (reservedRemaining_<estimate) detail::fail(QStringLiteral("列式磁盘预留小于当前批次。"));
            return;
        }
        if (reservedRemaining_>=estimate) return;
        const qint64 newRemaining=reservedRemaining_+qMax(refillBytes,estimate-reservedRemaining_);
        if (!HistoryCacheCoordinator::resizeDiskReservation(diskReservation_,newRemaining,&reason)) {
            const qint64 exact=reservedRemaining_+(estimate-reservedRemaining_);
            if (exact!=newRemaining&&!HistoryCacheCoordinator::resizeDiskReservation(diskReservation_,exact,&reason))
                detail::fail(reason.isEmpty()?QStringLiteral("无法扩展列式磁盘预留。") : reason);
            if (exact==newRemaining) detail::fail(reason.isEmpty()?QStringLiteral("无法扩展列式磁盘预留。") : reason);
            reservedRemaining_=exact;
            return;
        }
        reservedRemaining_=newRemaining;
    }

    static qint64 estimateBytes(const Sample& sample) {
        qint64 result = sizeof(Sample) + sample.sourceBytes.size();
        const QString* strings[] = {&sample.telemetryId,&sample.enumText,&sample.rawValue,&sample.rawHex,
            &sample.clockDomain,&sample.engineeringText,&sample.session,&sample.recordFile,&sample.source,&sample.channel};
        for (const auto* value : strings) result += qint64(value->size()) * 2;
        return result;
    }
    QSqlDatabase* database_ = nullptr;
    QString cacheFile_,session_;
    QHash<QString,QVector<Sample>> samples_;
    qint64 bufferedBytes_ = 0, bufferedSamples_ = 0;
    HistoryCacheCoordinator::DiskLease diskReservation_;
    qint64 reservedRemaining_ = 0;
    WriterTimings* timings_ = nullptr;
};

inline QStringList validate(QSqlDatabase& db, const QString& cacheFile) {
    QStringList invalidIds;
    if (!detail::tableExists(db, QStringLiteral("columnar_block"))) return invalidIds;
    QSqlQuery rows(db);
    rows.exec(QStringLiteral("SELECT session,id,block_id,path,format_version,sample_count,byte_length,min_time_ns,max_time_ns,min_seq,max_seq FROM columnar_block"));
    if (rows.lastError().isValid()) detail::fail(QStringLiteral("读取列式块清单失败：") + rows.lastError().text());
    struct Broken { QString session,id,blockId,relative,file; };
    QVector<Broken> broken;
    while (rows.next()) {
        const QString session = rows.value(0).toString(), id = rows.value(1).toString();
        const QString blockId = rows.value(2).toString(), relative = rows.value(3).toString();
        const QString file = detail::blockFile(cacheFile,id,blockId);
        Block block{file,id,rows.value(7).toLongLong(),rows.value(8).toLongLong(),
            rows.value(9).toLongLong(),rows.value(10).toLongLong(),rows.value(5).toLongLong(),
            QString::fromLatin1(detail::storeName)};
        const bool validVersion = rows.value(4).toUInt() == detail::formatVersion;
        const bool validPath = detail::expectedPath(cacheFile,id,blockId,relative);
        const QFileInfo info(file);
        const bool validLength = info.exists() && info.isFile() && info.size() == rows.value(6).toLongLong();
        if (!validVersion || !validPath || !validLength || !detail::validateFile(file,block))
            broken.append({session,id,blockId,relative,file});
    }
    rows.finish();
    if (!broken.isEmpty()) {
        for (const auto& item : broken) if (!invalidIds.contains(item.id)) invalidIds.append(item.id);
        invalidIds.sort(Qt::CaseSensitive);
        QSqlQuery begin(db); begin.prepare(QStringLiteral("SAVEPOINT history_sample_validate_all"));
        detail::checkedExec(begin, QStringLiteral("建立列式校验保存点失败"));
        try {
            for (const auto& item : broken) {
                QSqlQuery remove(db); remove.prepare(QStringLiteral("DELETE FROM columnar_block WHERE session=? AND id=? AND block_id=?"));
                remove.addBindValue(item.session); remove.addBindValue(item.id); remove.addBindValue(item.blockId);
                detail::checkedExec(remove, QStringLiteral("删除失效列式清单失败"));
            }
            detail::invalidateCoverage(db, invalidIds);
            QSqlQuery release(db); release.prepare(QStringLiteral("RELEASE SAVEPOINT history_sample_validate_all"));
            detail::checkedExec(release, QStringLiteral("提交列式校验保存点失败"));
        } catch (...) {
            QSqlQuery rollback(db); rollback.exec(QStringLiteral("ROLLBACK TO SAVEPOINT history_sample_validate_all"));
            rollback.exec(QStringLiteral("RELEASE SAVEPOINT history_sample_validate_all"));
            throw;
        }
        for (const auto& item : broken) {
            if (detail::expectedPath(cacheFile,item.id,item.blockId,item.relative)) {
                QFile file(item.file); if (file.exists()) file.remove();
            }
        }
    }
    return invalidIds;
}

inline QVector<Block> blocks(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const QStringList& ids, qint64 fromNs, qint64 toNs, qint64 upperSeq) {
    return detail::queryBlocks(db,cacheFile,session,ids,fromNs,toNs,upperSeq);
}

inline bool readBlock(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const Block& block, qint64 fromNs, qint64 toNs, qint64 upperSeq,
    const std::atomic_bool& cancel, const std::function<bool(const Sample&)>& visitor) {
    if (fromNs > toNs || cancel.load(std::memory_order_relaxed)) return false;
    if (!detail::manifestContains(db,cacheFile,session,block,upperSeq))
        detail::fail(QStringLiteral("列式块不在当前有效清单中。"));
    detail::BlockView view;
    if (!view.open(block.file,&block)) detail::fail(QStringLiteral("列式块格式或边界校验失败：") + block.file);
    for (quint32 i = view.lowerBoundTime(fromNs); i < view.count(); ++i) {
        if (cancel.load(std::memory_order_relaxed)) return false;
        const qint64 time=view.timeAt(i);
        if (time>toNs) break;
        if (view.sequenceAt(i)>upperSeq) continue;
        auto sample = view.sampleAt(i,block.id);
        if (sample.session != session) detail::fail(QStringLiteral("列式块包含不同录制身份。"));
        if (!visitor(sample)) return false;
    }
    return !cancel.load(std::memory_order_relaxed);
}

inline bool readPlotBlock(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const Block& block, qint64 fromNs, qint64 toNs, qint64 upperSeq,
    const std::atomic_bool& cancel, const std::function<bool(const Sample&)>& visitor,
    bool rawMode = false) {
    if (fromNs>toNs || cancel.load(std::memory_order_relaxed)) return false;
    if (!detail::manifestContains(db,cacheFile,session,block,upperSeq))
        detail::fail(QStringLiteral("列式块不在当前有效清单中。"));
    if (QFileInfo(block.file).size()!=block.byteLength)
        detail::fail(QStringLiteral("列式块长度与有效清单不一致：")+block.file);
    detail::BlockView view;
    if (!view.open(block.file,&block)) detail::fail(QStringLiteral("列式块格式或边界校验失败：")+block.file);
    for (quint32 i=view.lowerBoundTime(fromNs);i<view.count();++i) {
        if (cancel.load(std::memory_order_relaxed)) return false;
        const qint64 time=view.timeAt(i);
        if (time>toNs) break;
        if (view.sequenceAt(i)>upperSeq) continue;
        auto sample=view.sampleAt(i,block.id,rawMode,rawMode?QString():session);
        if (rawMode&&sample.session!=session) detail::fail(QStringLiteral("列式块包含不同录制身份。"));
        if (!visitor(sample)) return false;
    }
    return !cancel.load(std::memory_order_relaxed);
}

// Restore ordered, non-overlapping ordinal ranges from one manifested block.
// Each pair is (firstOrdinal, count); includePayload=true returns every
// persisted display/raw field, while false keeps numeric plot reads light.
inline bool readBlockOrdinals(QSqlDatabase& db, const QString& cacheFile,
    const QString& session, const Block& block,
    const QVector<QPair<quint32,quint32>>& ranges,
    qint64 upperSeq, const std::atomic_bool& cancel,
    const std::function<bool(const Sample&)>& visitor, bool includePayload = false) {
    if (cancel.load(std::memory_order_relaxed)) return false;
    if (ranges.isEmpty()) return true;
    if (!detail::manifestContains(db,cacheFile,session,block,upperSeq))
        detail::fail(QStringLiteral("列式块不在当前有效清单中。"));
    if (QFileInfo(block.file).size()!=block.byteLength)
        detail::fail(QStringLiteral("列式块长度与有效清单不一致：")+block.file);
    detail::BlockView view;
    if (!view.open(block.file,&block))
        detail::fail(QStringLiteral("列式块格式或边界校验失败：")+block.file);
    quint32 previousEnd=0;
    bool hasPreviousRange=false;
    for (const auto& range : ranges) {
        const quint32 firstOrdinal=range.first;
        const quint32 count=range.second;
        if (firstOrdinal>view.count()||count>view.count()-firstOrdinal)
            detail::fail(QStringLiteral("列式 ordinal 范围超出块边界：")+block.file);
        if (hasPreviousRange&&firstOrdinal<previousEnd)
            detail::fail(QStringLiteral("列式 ordinal 范围未按顺序排列或存在重叠：")+block.file);
        previousEnd=firstOrdinal+count;
        hasPreviousRange=true;
        for (quint32 ordinal=firstOrdinal;ordinal<previousEnd;++ordinal) {
            if (cancel.load(std::memory_order_relaxed)) return false;
            if (view.sequenceAt(ordinal)>upperSeq) continue;
            if (!includePayload&&view.storedSessionAt(ordinal)!=session)
                detail::fail(QStringLiteral("列式块包含不同录制身份。"));
            auto sample=view.sampleAt(ordinal,block.id,includePayload,includePayload?QString():session);
            if (includePayload&&sample.session!=session)
                detail::fail(QStringLiteral("列式块包含不同录制身份。"));
            if (!visitor(sample)) return false;
        }
    }
    return !cancel.load(std::memory_order_relaxed);
}

inline bool readImpl(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const QStringList& ids, qint64 fromNs, qint64 toNs, qint64 upperSeq,
    const std::atomic_bool& cancel, const std::function<bool(const Sample&)>& visitor,
    bool includePayload) {
    if (fromNs > toNs || ids.isEmpty()) return !cancel.load(std::memory_order_relaxed);
    auto rows = detail::queryBlocks(db,cacheFile,session,ids,fromNs,toNs,upperSeq);
    QStringList orderedIds = ids; orderedIds.removeDuplicates(); orderedIds.sort(Qt::CaseSensitive);
    for (const auto& id : orderedIds) {
        if (cancel.load(std::memory_order_relaxed)) return false;
        QVector<Block> forId;
        for (const auto& block : rows) if (block.id == id) forId.append(block);
        std::stable_sort(forId.begin(),forId.end(),[](const Block& a,const Block& b) {
            if (a.minTime != b.minTime) return a.minTime < b.minTime;
            if (a.maxTime != b.maxTime) return a.maxTime < b.maxTime;
            if (a.minSequence != b.minSequence) return a.minSequence < b.minSequence;
            return a.file < b.file;
        });
        int begin = 0;
        while (begin < forId.size()) {
            if (cancel.load(std::memory_order_relaxed)) return false;
            int end = begin + 1; qint64 groupMax = forId[begin].maxTime;
            while (end < forId.size() && forId[end].minTime <= groupMax) {
                groupMax = qMax(groupMax,forId[end].maxTime); ++end;
            }
            if (end - begin == 1) {
                const auto& block = forId[begin];
                if (QFileInfo(block.file).size()!=block.byteLength)
                    detail::fail(QStringLiteral("列式块长度与有效清单不一致：")+block.file);
                detail::BlockView view;
                if (!view.open(block.file,&block)) detail::fail(QStringLiteral("列式块格式或边界校验失败：") + block.file);
                Sample previous; bool hasPrevious = false;
                for (quint32 i = view.lowerBoundTime(fromNs); i < view.count(); ++i) {
                    if (cancel.load(std::memory_order_relaxed)) return false;
                    const qint64 time=view.timeAt(i);
                    if (time>toNs) break;
                    if (view.sequenceAt(i)>upperSeq) continue;
                    auto sample = view.sampleAt(i,id,includePayload,includePayload?QString():session);
                    if (sample.session != session) detail::fail(QStringLiteral("列式块包含不同录制身份。"));
                    if (hasPrevious && detail::sameIdentity(previous,sample)) continue;
                    if (!visitor(sample)) return false;
                    previous = std::move(sample); hasPrevious = true;
                }
            } else {
                struct Cursor { detail::BlockView view; quint32 index = 0; Sample current; };
                std::vector<std::unique_ptr<Cursor>> cursors; cursors.reserve(size_t(end-begin));
                const auto advance=[&](Cursor& cursor) {
                    while(cursor.index<cursor.view.count()) {
                        const qint64 time=cursor.view.timeAt(cursor.index);
                        if(time>toNs)return false;
                        if(cursor.view.sequenceAt(cursor.index)>upperSeq){++cursor.index;continue;}
                        cursor.current=cursor.view.sampleAt(cursor.index,id,includePayload,includePayload?QString():session);
                        return true;
                    }
                    return false;
                };
                for (int i = begin; i < end; ++i) {
                    if (QFileInfo(forId[i].file).size()!=forId[i].byteLength)
                        detail::fail(QStringLiteral("列式块长度与有效清单不一致：")+forId[i].file);
                    auto cursor = std::make_unique<Cursor>();
                    if (!cursor->view.open(forId[i].file,&forId[i]))
                        detail::fail(QStringLiteral("列式块格式或边界校验失败：") + forId[i].file);
                    cursor->index=cursor->view.lowerBoundTime(fromNs);
                    if(advance(*cursor)) {
                        if(cursor->current.session!=session)detail::fail(QStringLiteral("列式块包含不同录制身份。"));
                        cursors.push_back(std::move(cursor));
                    }
                }
                struct Compare {
                    const std::vector<std::unique_ptr<Cursor>>* cursors = nullptr;
                    bool operator()(size_t a,size_t b) const {
                        return detail::sampleLess((*cursors)[b]->current,(*cursors)[a]->current);
                    }
                };
                std::priority_queue<size_t,std::vector<size_t>,Compare> heap(Compare{&cursors});
                for (size_t i = 0; i < cursors.size(); ++i) heap.push(i);
                Sample previous; bool hasPrevious = false;
                while (!heap.empty()) {
                    if (cancel.load(std::memory_order_relaxed)) return false;
                    const size_t cursorIndex = heap.top(); heap.pop();
                    auto& cursor = *cursors[cursorIndex]; const auto sample = cursor.current;
                    if (sample.session != session) detail::fail(QStringLiteral("列式块包含不同录制身份。"));
                    if (!(hasPrevious && detail::sameIdentity(previous,sample))) {
                        if (!visitor(sample)) return false;
                        previous = sample; hasPrevious = true;
                    }
                    ++cursor.index;
                    if (advance(cursor)) heap.push(cursorIndex);
                }
            }
            begin = end;
        }
    }
    return !cancel.load(std::memory_order_relaxed);
}

inline bool read(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const QStringList& ids, qint64 fromNs, qint64 toNs, qint64 upperSeq,
    const std::atomic_bool& cancel, const std::function<bool(const Sample&)>& visitor) {
    return readImpl(db,cacheFile,session,ids,fromNs,toNs,upperSeq,cancel,visitor,true);
}

inline bool readPlot(QSqlDatabase& db, const QString& cacheFile, const QString& session,
    const QStringList& ids, qint64 fromNs, qint64 toNs, qint64 upperSeq,
    const std::atomic_bool& cancel, const std::function<bool(const Sample&)>& visitor,
    bool rawMode = false) {
    return readImpl(db,cacheFile,session,ids,fromNs,toNs,upperSeq,cancel,visitor,rawMode);
}

inline QVector<Sample> readSelected(QSqlDatabase& db, const QString& cacheFile,
    const QString& session, const QVector<Sample>& identities, const std::atomic_bool& cancel) {
    if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
    QVector<Sample> result(identities.size());
    if (identities.isEmpty()) return result;
    QStringList ids; qint64 fromNs=identities.front().timeNs,toNs=identities.front().timeNs,upperSeq=0;
    for (const auto& identity : identities) {
        if (identity.telemetryId.isEmpty() || (!identity.session.isEmpty()&&identity.session!=session))
            detail::fail(QStringLiteral("绘图代表点的录制身份无效。"));
        if (!ids.contains(identity.telemetryId)) ids.append(identity.telemetryId);
        fromNs=qMin(fromNs,identity.timeNs);toNs=qMax(toNs,identity.timeNs);upperSeq=qMax(upperSeq,identity.sequence);
    }
    auto available=detail::queryBlocks(db,cacheFile,session,ids,fromNs,toNs,upperSeq);
    QHash<QString,int> blockByFile;
    QVector<Block> selectedBlocks;
    QVector<QVector<int>> wantedByBlock;
    for (int wanted=0;wanted<identities.size();++wanted) {
        if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
        const auto& identity=identities[wanted];
        for (const auto& block : available) {
            if (block.id!=identity.telemetryId||identity.timeNs<block.minTime||identity.timeNs>block.maxTime
                ||identity.sequence<block.minSequence||identity.sequence>block.maxSequence) continue;
            int index=blockByFile.value(block.file,-1);
            if (index<0) {index=selectedBlocks.size();blockByFile.insert(block.file,index);selectedBlocks.append(block);wantedByBlock.append(QVector<int>{});}
            wantedByBlock[index].append(wanted);
        }
    }
    QVector<bool> found(identities.size(),false);
    for (int blockIndex=0;blockIndex<selectedBlocks.size();++blockIndex) {
        if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
        const auto& block=selectedBlocks[blockIndex];
        if (QFileInfo(block.file).size()!=block.byteLength)
            detail::fail(QStringLiteral("列式块长度与有效清单不一致：")+block.file);
        detail::BlockView view;
        if (!view.open(block.file,&block)) detail::fail(QStringLiteral("列式块格式或边界校验失败：")+block.file);
        auto& wanted=wantedByBlock[blockIndex];
        std::stable_sort(wanted.begin(),wanted.end(),[&](int a,int b) {
            const auto& left=identities[a];const auto& right=identities[b];
            if(left.timeNs!=right.timeNs)return left.timeNs<right.timeNs;
            if(left.sequence!=right.sequence)return left.sequence<right.sequence;
            return left.logicalFrame<right.logicalFrame;
        });
        for (const int wantedIndex : wanted) {
            if (found[wantedIndex]) continue;
            if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
            const auto& identity=identities[wantedIndex];
            quint32 row=view.lowerBoundTime(identity.timeNs);
            for (;row<view.count();++row) {
                const auto time=view.timeAt(row);
                if (time!=identity.timeNs) break;
                if (view.sequenceAt(row)==identity.sequence&&view.logicalAt(row)==identity.logicalFrame) {
                    result[wantedIndex]=view.sampleAt(row,block.id,true);
                    if (result[wantedIndex].session!=session) detail::fail(QStringLiteral("列式块录制身份与查询不一致。"));
                    found[wantedIndex]=true;break;
                }
            }
        }
    }
    for (int i=0;i<found.size();++i) {
        if (!found[i]) detail::fail(QStringLiteral("绘图代表点身份未在有效列式块中找到：")
            +identities[i].telemetryId+QLatin1Char('/')+QString::number(identities[i].sequence));
    }
    return result;
}

inline QVector<Sample> readNearestGroups(QSqlDatabase& db, const QString& cacheFile,
    const QString& session, const QString& id, qint64 targetNs, qint64 fromNs, qint64 toNs,
    qint64 upperSeq, const std::atomic_bool& cancel) {
    if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
    if (id.isEmpty()||fromNs>toNs) return {};
    const auto candidates=detail::queryBlocks(db,cacheFile,session,{id},fromNs,toNs,upperSeq);
    bool exact=false;std::optional<qint64> predecessor,successor;
    for (const auto& block:candidates) {
        if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
        if (QFileInfo(block.file).size()!=block.byteLength)
            detail::fail(QStringLiteral("列式块长度与有效清单不一致：")+block.file);
        detail::BlockView view;
        if (!view.open(block.file,&block)) detail::fail(QStringLiteral("列式块格式或边界校验失败：")+block.file);
        const quint32 lower=view.lowerBoundTime(targetNs);
        if (targetNs>=fromNs&&targetNs<=toNs&&lower<view.count()&&view.timeAt(lower)==targetNs) {
            for (quint32 i=lower;i<view.count()&&view.timeAt(i)==targetNs;++i) {
                if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
                if (view.sequenceAt(i)<=upperSeq) {exact=true;break;}
            }
        }
        for (quint32 i=lower;i>0;) {
            --i;if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
            const qint64 time=view.timeAt(i);
            if (time<fromNs) break;
            if (time<targetNs&&view.sequenceAt(i)<=upperSeq) {
                if (!predecessor||time>*predecessor) predecessor=time;
                break;
            }
        }
        for (quint32 i=lower;i<view.count();++i) {
            if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
            const qint64 time=view.timeAt(i);
            if (time>toNs) break;
            if (time<fromNs) continue;
            if (time>targetNs&&view.sequenceAt(i)<=upperSeq) {
                if (!successor||time<*successor) successor=time;
                break;
            }
        }
    }
    QVector<qint64> selectedTimes;
    if (exact) selectedTimes.append(targetNs);
    else {
        if (predecessor) selectedTimes.append(*predecessor);
        if (successor&&(!predecessor||*successor!=*predecessor)) selectedTimes.append(*successor);
    }
    QVector<Sample> result;QSet<QString> emitted;
    for (const auto& block:candidates) {
        if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
        bool hasSelectedTime=false;
        for (const qint64 selectedTime:selectedTimes)
            if (selectedTime>=block.minTime&&selectedTime<=block.maxTime&&block.minSequence<=upperSeq)hasSelectedTime=true;
        if(!hasSelectedTime)continue;
        if (QFileInfo(block.file).size()!=block.byteLength)
            detail::fail(QStringLiteral("列式块长度与有效清单不一致：")+block.file);
        detail::BlockView view;
        if (!view.open(block.file,&block)) detail::fail(QStringLiteral("列式块格式或边界校验失败：")+block.file);
        for (const qint64 selectedTime:selectedTimes) {
            if(selectedTime<block.minTime||selectedTime>block.maxTime)continue;
            for (quint32 i=view.lowerBoundTime(selectedTime);i<view.count();++i) {
                if (cancel.load(std::memory_order_relaxed)) detail::fail(QStringLiteral("CANCELLED"));
                const qint64 time=view.timeAt(i);if(time!=selectedTime)break;
                if(view.sequenceAt(i)>upperSeq)continue;
                auto sample=view.sampleAt(i,id,true);
                if(sample.session!=session)detail::fail(QStringLiteral("列式块录制身份与查询不一致。"));
                const QString identity=QString::number(sample.sequence)+QChar(31)+QString::number(sample.logicalFrame);
                if(emitted.contains(identity))continue;
                emitted.insert(identity);result.append(std::move(sample));
            }
        }
    }
    if (!exact) {
        if (predecessor&&std::none_of(result.cbegin(),result.cend(),[&](const Sample& sample){return sample.timeNs==*predecessor;}))
            detail::fail(QStringLiteral("最近前驱观测未能从有效列式块恢复。"));
        if (successor&&std::none_of(result.cbegin(),result.cend(),[&](const Sample& sample){return sample.timeNs==*successor;}))
            detail::fail(QStringLiteral("最近后继观测未能从有效列式块恢复。"));
    }
    std::stable_sort(result.begin(),result.end(),detail::sampleLess);
    return result;
}

} // namespace HistorySampleStore
