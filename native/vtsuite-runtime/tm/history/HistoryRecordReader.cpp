#include "HistoryRecordReader.h"
#include "RawPacketCodec.h"

#include <algorithm>
#include <limits>

using namespace HistorySql;

namespace {
QString packetSelect(int schema)
{
    return QStringLiteral("SELECT seq,receive_ns,monotonic_ns,source,channel,raw")
        + (schema == 4 ? QStringLiteral(",raw_length") : QString{})
        + QStringLiteral(" FROM packet ");
}

RawHistoryPacket packet(const QSqlQuery& query, int schema)
{
    const auto stored = query.value(5).toByteArray();
    const auto raw = schema == 4
        ? RawPacketCodec::decode(stored, query.value(6).toLongLong(), schema) : stored;
    return {query.value(0).toLongLong(), query.value(1).toLongLong(),
            query.value(2).toLongLong(), query.value(3).toString(),
            query.value(4).toString(), raw};
}
}

HistoryRecordReader::HistoryRecordReader(const QString& path, const QString& role)
    : connection_(path, true, role.isEmpty() ? QStringLiteral("history_raw_reader") : role)
{
    auto version = sql(connection_.db, QStringLiteral("PRAGMA user_version"));
    if (version.next()) schemaVersion_ = version.value(0).toInt();
    else if (version.lastError().isValid()) fail(version.lastError(), version, "step");
    if (schemaVersion_ != 1 && schemaVersion_ != 3 && schemaVersion_ != 4) {
        fail(QStringLiteral("该历史数据库结构版本 %1 暂不支持；原文件未修改。")
                 .arg(schemaVersion_));
    }
}

QString HistoryRecordReader::sessionId()
{
    auto query = sql(connection_.db, QStringLiteral("SELECT id FROM session"));
    if (!query.next()) {
        if (query.lastError().isValid()) fail(query.lastError(), query, "step");
        fail(QStringLiteral("缺少记录会话"));
    }
    return query.value(0).toString();
}

HistoryRecordingMetadata HistoryRecordReader::recordingMetadata()
{
    HistoryRecordingMetadata metadata;
    metadata.schemaVersion = schemaVersion_;
    auto session = sql(connection_.db, QStringLiteral("SELECT id,state,started_ns FROM session"));
    if (!session.next()) fail(QStringLiteral("缺少记录会话"));
    metadata.sessionId = session.value(0).toString();
    metadata.state = session.value(1).toString();
    metadata.startedNs = session.value(2).toLongLong();
    session.finish();
    // Separate endpoints use the primary key and the recording's time index.
    auto range = sql(connection_.db, QStringLiteral(
        "SELECT COALESCE((SELECT MAX(seq) FROM packet),0),"
        "(SELECT MIN(receive_ns) FROM packet),(SELECT MAX(receive_ns) FROM packet)"));
    if (range.next()) {
        metadata.upperSequence = range.value(0).toLongLong();
        metadata.minReceiveNs = range.value(1).toLongLong();
        metadata.maxReceiveNs = range.value(2).toLongLong();
    }
    return metadata;
}

bool HistoryRecordReader::hasPackets(qint64 fromNs, qint64 toNs)
{
    QSqlQuery query(connection_.db);
    query.prepare(QStringLiteral(
        "SELECT 1 FROM packet WHERE receive_ns>=? AND receive_ns<=? LIMIT 1"));
    query.addBindValue(fromNs);
    query.addBindValue(toNs);
    exec(query);
    return query.next();
}

HistoryPacketRange HistoryRecordReader::packetRange(
    qint64 fromNs, qint64 toNs, qint64 upperSequence)
{
    QSqlQuery query(connection_.db);
    query.prepare(QStringLiteral(
        "SELECT MIN(seq),MAX(seq),COUNT(*),MIN(receive_ns),MAX(receive_ns) FROM packet "
        "WHERE receive_ns>=? AND receive_ns<=? AND seq<=?"));
    query.addBindValue(fromNs);
    query.addBindValue(toNs);
    query.addBindValue(upperSequence);
    exec(query);
    if (!query.next()) return {};
    return {query.value(0).toLongLong(), query.value(1).toLongLong(),
            query.value(2).toLongLong(), query.value(3).toLongLong(),query.value(4).toLongLong()};
}

QVector<RawHistoryPacket> HistoryRecordReader::readBatch(
    qint64 afterSequence, qint64 upperSequence, int limit)
{
    QSqlQuery query(connection_.db);
    if (!query.prepare(packetSelect(schemaVersion_) + QStringLiteral(
        "WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?")))
        fail(query.lastError(), query, "prepare");
    query.addBindValue(afterSequence);
    query.addBindValue(upperSequence);
    query.addBindValue(qMax(1, limit));
    exec(query);
    QVector<RawHistoryPacket> packets;
    qint64 previous = afterSequence;
    while (query.next()) {
        auto current = packet(query,schemaVersion_);
        if (current.sequence <= previous || current.sequence > upperSequence)
            fail(QStringLiteral("历史报文游标未正确推进：前序 %1，当前 %2，上界 %3。")
                     .arg(previous).arg(current.sequence).arg(upperSequence));
        previous = current.sequence;
        packets.append(std::move(current));
    }
    if (query.lastError().isValid()) fail(query.lastError(), query, "step");
    return packets;
}

QVector<RawHistoryPacket> HistoryRecordReader::readMetadataBatch(
    qint64 afterSequence,qint64 upperSequence,int limit)
{
    QSqlQuery query(connection_.db);
    query.setForwardOnly(true);
    query.prepare(QStringLiteral(
        "SELECT seq,receive_ns,monotonic_ns,source,channel FROM packet "
        "WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?"));
    query.addBindValue(afterSequence);
    query.addBindValue(upperSequence);
    query.addBindValue(qMax(1,limit));
    exec(query);
    QVector<RawHistoryPacket> packets;
    qint64 previous=afterSequence;
    while(query.next()) {
        RawHistoryPacket current{query.value(0).toLongLong(),query.value(1).toLongLong(),
            query.value(2).toLongLong(),query.value(3).toString(),query.value(4).toString(),{}};
        if(current.sequence<=previous||current.sequence>upperSequence)
            fail(QStringLiteral("历史元数据游标未正确推进：前序 %1，当前 %2，上界 %3。")
                .arg(previous).arg(current.sequence).arg(upperSequence));
        previous=current.sequence;
        if(current.source==querySource_)current.source=querySource_;else querySource_=current.source;
        if(current.channel==queryChannel_)current.channel=queryChannel_;else queryChannel_=current.channel;
        packets.append(std::move(current));
    }
    if(query.lastError().isValid())fail(query.lastError().text());
    return packets;
}

QVector<RawHistoryPacket> HistoryRecordReader::readMetadataTail(
    qint64 afterSequence,qint64 upperSequence,int limit)
{
    QVector<RawHistoryPacket> packets;
    if(upperSequence<=afterSequence)return packets;
    QSqlQuery query(connection_.db);
    query.setForwardOnly(true);
    // Reverse index walk on the packet primary key: the tail of the prefix in
    // one seek instead of one row visit per prefix packet.
    query.prepare(QStringLiteral(
        "SELECT seq,receive_ns,monotonic_ns,source,channel FROM packet "
        "WHERE seq>? AND seq<=? ORDER BY seq DESC LIMIT ?"));
    query.addBindValue(afterSequence);
    query.addBindValue(upperSequence);
    query.addBindValue(qMax(1,limit));
    exec(query);
    while(query.next())
        packets.append(RawHistoryPacket{query.value(0).toLongLong(),query.value(1).toLongLong(),
            query.value(2).toLongLong(),query.value(3).toString(),query.value(4).toString(),{}});
    if(query.lastError().isValid())fail(query.lastError().text());
    std::reverse(packets.begin(),packets.end());
    return packets;
}

QVector<RawHistoryPacket> HistoryRecordReader::readReceiveDescending(qint64 fromNs,qint64 toNs,
    qint64 firstSequence,qint64 upperSequence,const QString& source,const QString& channel,
    bool hasCursor,qint64 beforeReceiveNs,qint64 beforeSequence,int limit)
{
    QVector<RawHistoryPacket> packets;
    if(fromNs>toNs||firstSequence<1||upperSequence<firstSequence)
        return packets;
    QSqlQuery query(connection_.db);query.setForwardOnly(true);
    QString statement=packetSelect(schemaVersion_)+QStringLiteral(
        "WHERE receive_ns>=? AND receive_ns<=? AND seq>=? AND seq<=? AND source=? AND channel=?");
    if(hasCursor)statement+=QStringLiteral(" AND (receive_ns,seq)<(?,?)");
    statement+=QStringLiteral(" ORDER BY receive_ns DESC,seq DESC LIMIT ?");
    query.prepare(statement);query.addBindValue(fromNs);
    // Advance the indexed upper bound as well as the duplicate-time cursor.
    // Leaving it at the original target makes every page revisit its prefix.
    query.addBindValue(hasCursor?qMin(toNs,beforeReceiveNs):toNs);
    query.addBindValue(firstSequence);query.addBindValue(upperSequence);
    query.addBindValue(source);query.addBindValue(channel);
    if(hasCursor){query.addBindValue(beforeReceiveNs);query.addBindValue(beforeSequence);}
    query.addBindValue(qMax(1,limit));exec(query);
    qint64 previousTime=std::numeric_limits<qint64>::max(),previousSequence=std::numeric_limits<qint64>::max();
    while(query.next()) {
        auto current=packet(query,schemaVersion_);
        if(current.sequence<firstSequence||current.sequence>upperSequence
            ||current.receiveNs<fromNs||current.receiveNs>toNs
            ||current.receiveNs>previousTime
            ||(current.receiveNs==previousTime&&current.sequence>=previousSequence))
            fail(QStringLiteral("历史逆序报文游标未正确推进：时间 %1，序号 %2。")
                .arg(current.receiveNs).arg(current.sequence));
        previousTime=current.receiveNs;previousSequence=current.sequence;
        packets.append(std::move(current));
    }
    if(query.lastError().isValid())fail(query.lastError().text());
    return packets;
}

RawHistoryPacket HistoryRecordReader::rawPacket(qint64 sequence)
{
    QSqlQuery query(connection_.db);
    if (!query.prepare(packetSelect(schemaVersion_) + QStringLiteral("WHERE seq=?")))
        fail(query.lastError(), query, "prepare");
    query.addBindValue(sequence);
    exec(query);
    if (!query.next()) {
        if (query.lastError().isValid()) fail(query.lastError(), query, "step");
        fail(QStringLiteral("原始会话或报文不可用。"));
    }
    return packet(query,schemaVersion_);
}

QVector<RawHistoryPacket> HistoryRecordReader::readQueryBatch(qint64 afterSequence,qint64 upperSequence)
{
    if(!queryBatch_) {
        queryBatch_=std::make_unique<QSqlQuery>(connection_.db);
        queryBatch_->setForwardOnly(true);
        if(!queryBatch_->prepare(packetSelect(schemaVersion_) + QStringLiteral(
            "WHERE seq>? AND seq<=? ORDER BY seq LIMIT 4096")))fail(queryBatch_->lastError().text());
    }
    auto& query=*queryBatch_;query.bindValue(0,afterSequence);query.bindValue(1,upperSequence);exec(query);
    QVector<RawHistoryPacket> packets;packets.reserve(1024);
    qint64 previous=afterSequence,bytes=0;
    while(query.next()) {
        auto current=packet(query,schemaVersion_);
        if(current.sequence<=previous||current.sequence>upperSequence)
            fail(QStringLiteral("历史报文游标未正确推进：前序 %1，当前 %2，上界 %3。")
                .arg(previous).arg(current.sequence).arg(upperSequence));
        previous=current.sequence;
        if(current.source==querySource_)current.source=querySource_;else querySource_=current.source;
        if(current.channel==queryChannel_)current.channel=queryChannel_;else queryChannel_=current.channel;
        bytes+=current.raw.size()+sizeof(RawHistoryPacket)+(current.source.size()+current.channel.size())*2;
        packets.append(std::move(current));
        if(bytes>=8*1024*1024)break;
    }
    if(query.lastError().isValid())fail(query.lastError().text());
    query.finish(); // Release the SQLite read snapshot between bounded batches.
    return packets;
}
