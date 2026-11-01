#include "ObservationRecorder.h"


#include "core/TelemetryManager.h"
#include "core/TelemetryStore.h"
#include "history/HistorySql.h"

#include <QElapsedTimer>
#include <QMap>
#include <QSet>
#include <QThread>

#include <algorithm>
#include <exception>
#include <map>

namespace VtmHistory {
namespace {
constexpr int observationsPerWrite=4096;

QString observationPath(const QString& root,const QString& session,const QString& fingerprint,Backend backend)
{
    Q_UNUSED(fingerprint); if(backend!=Backend::SQLite)HistorySql::fail(QStringLiteral("VTSuite production recording requires SQLite.")); return QDir(root).filePath(session+QStringLiteral(".sqlite"));
}

std::unique_ptr<ObservationStore> openObservationStore(const QString& path,Backend backend)
{
    if(backend!=Backend::SQLite)HistorySql::fail(QStringLiteral("VTSuite production recording requires SQLite."));return openSQLite(path,true);
}
}

ObservationRecorder::ObservationRecorder(QObject* parent):QObject(parent) {}

ObservationRecorder::~ObservationRecorder()
{
    stop();
}

bool ObservationRecorder::start(const QString& root,const QString& session,
    const QString& fingerprint,const QVector<TelemetryDefinition>& definitions,
    quint64 decodeGeneration,QString* error,Backend backend)
{
    stop();
    auto reject=[&](const QString& message) {
        if(error)*error=message;
        emit failed(message);
        return false;
    };
    if(root.trimmed().isEmpty()||session.trimmed().isEmpty()||fingerprint.trimmed().isEmpty()) {
        return reject(QStringLiteral("派生观测录制缺少目录、session 或解码指纹。"));
    }

    QVector<TelemetryDefinition> ordered=definitions;std::sort(ordered.begin(),ordered.end(),[](const auto& a,const auto& b){return a.id<b.id;});QVector<Variable> variables;variables.reserve(ordered.size());qint64 variableKey=0;for(const auto& definition:ordered)variables.append(variableFromDefinition(definition,++variableKey));
    if(variables.isEmpty()) {
        return reject(QStringLiteral("当前协议没有可登记的遥测变量。"));
    }

    QString path;
    try {path=observationPath(root,session,fingerprint,backend);}
    catch(const std::exception& exception) {
        return reject(QString::fromUtf8(exception.what()));
    }

    {
        QMutexLocker lock(&mutex_);
        queue_.clear();
        root_=root;session_=session;fingerprint_=fingerprint;decodeGeneration_=decodeGeneration;
        error_.clear();state_=QStringLiteral("STARTING");queuedBytes_=peakBytes_=0;
        committedUpper_=processedUpper_=coverageUpper_=storedRows_=0;
        writtenBatches_=batchWriteNs_=0;
        stateIndexEventsWritten_=stateIndexBlocksWritten_=stateIndexRollupsWritten_=0;
        stateIndexBytesWritten_=stateIndexBuildNs_=0;
        stateIndexAppendCalls_=stateIndexObservationsIndexed_=0;
        stateIndexEventPayloadReads_=stateIndexEventPayloadReadBytes_=0;
        stateIndexEventPayloadDecodeNs_=stateIndexEventPayloadEncodeNs_=0;
        stateIndexFrontierReads_=stateIndexFrontierWrites_=0;
        stateIndexRollupRowsRead_=stateIndexRollupPayloadReadBytes_=0;
        stateIndexRollupDecodeNs_=stateIndexRollupPayloadEncodeNs_=0;
        stateIndexRollupLookupQueries_=stateIndexRollupInserts_=0;
        stateIndexRollupUpserts_=stateIndexSqlStatements_=stateIndexSqlNs_=0;
        stateIndexError_.clear();
        initializedOk_=false;accepting_=true;stopRequested_=false;faulted_=false;
    }
    worker_=std::unique_ptr<QThread>(QThread::create([this,path,session,fingerprint,definitions,variables,decodeGeneration,backend] {
        run(path,session,fingerprint,definitions,variables,decodeGeneration,backend);
    }));
    worker_->start();

    QElapsedTimer timeout;timeout.start();
    QMutexLocker lock(&mutex_);
    while(state_==QStringLiteral("STARTING")) {
        const qint64 remaining=5000-timeout.elapsed();
        if(remaining<=0||!initialized_.wait(&mutex_,static_cast<unsigned long>(remaining))) {
            accepting_=false;stopRequested_=true;ready_.wakeAll();
            const QString message=QStringLiteral("等待派生观测库初始化超时。");
            if(error)*error=message;
            lock.unlock();emit failed(message);stop();return false;
        }
    }
    if(!initializedOk_) {
        const QString message=error_.isEmpty()?QStringLiteral("派生观测库初始化失败。"):error_;
        if(error)*error=message;
        lock.unlock();stop();return false;
    }
    if(error)error->clear();
    return true;
}

QString ObservationRecorder::domainIdentity(const Domain& domain)
{
    return domain.source+QChar(0x1f)+domain.channel+QChar(0x1f)+domain.clock
        +QChar(0x1f)+QString::number(domain.segment);
}

qint64 ObservationRecorder::eventBytes(const Event& event)
{
    qint64 bytes=sizeof(Event)+event.token.sessionId.size()*qsizetype(sizeof(QChar))
        +event.source.size()*qsizetype(sizeof(QChar))
        +event.channel.size()*qsizetype(sizeof(QChar))
        +event.epoch.size()*qsizetype(sizeof(QChar))
        +event.domain.source.size()*qsizetype(sizeof(QChar))
        +event.domain.channel.size()*qsizetype(sizeof(QChar))
        +event.domain.clock.size()*qsizetype(sizeof(QChar));
    for(const auto& row:event.observations)
        bytes+=sizeof(Observation)+row.raw.array.size()+row.engineering.array.size();
    if(event.kind==Event::Kind::DecodedFrame) {
        bytes+=sizeof(TelemetryBatch)+event.decodedBatch.conditionApplicability.size()
            *qint64(sizeof(int)+sizeof(TelemetryApplicability));
        const auto& batch=event.decodedBatch;
        bytes+=(batch.observation.sourceId.size()+batch.observation.streamEpoch.size()
            +batch.observation.clockDomain.size()+batch.sourceChannel.size()
            +batch.rawRecord.sessionId.size())*qsizetype(sizeof(QChar));
        for(const auto& update:event.decodedBatch.updates) {
            bytes+=sizeof(TelemetryUpdate)+update.rawBytes.size()+update.sourceRawBytes.size()
                +update.rawInteger.size()*qsizetype(sizeof(QChar))
                +update.logicalRawHex.size()*qsizetype(sizeof(QChar))
                +qint64(update.rawArray.size()+update.rawIntegerArray.size()+update.logicalRawHexArray.size())*8;
            for(const auto& value:update.rawIntegerArray)bytes+=value.size()*qsizetype(sizeof(QChar));
            for(const auto& value:update.logicalRawHexArray)bytes+=value.size()*qsizetype(sizeof(QChar));
        }
    }
    return bytes;
}

void ObservationRecorder::failQueueLocked(const QString& message,QString* emitMessage)
{
    if(faulted_)return;
    faulted_=true;accepting_=false;stopRequested_=true;state_=QStringLiteral("FAILED");error_=message;
    queue_.clear();queuedBytes_=0;
    if(emitMessage)*emitMessage=message;
    ready_.wakeAll();initialized_.wakeAll();
}

bool ObservationRecorder::enqueue(Event event)
{
    QString failure;
    {
        QMutexLocker lock(&mutex_);
        if(!accepting_||faulted_||event.token.sessionId!=session_||!event.token.isValid())return false;
        if((event.kind==Event::Kind::PacketStarted||event.kind==Event::Kind::Frame
            ||event.kind==Event::Kind::DecodedFrame
            ||event.kind==Event::Kind::PacketComplete)
            &&event.generation!=decodeGeneration_) {
            failQueueLocked(QStringLiteral("解码协议代次在录制期间发生变化；已停止派生观测写入。"),&failure);
        } else {
            if(event.kind==Event::Kind::Frame) {
                const bool identityMismatch=std::any_of(event.observations.cbegin(),event.observations.cend(),
                    [&](const Observation& row) {
                        return row.sequence!=event.token.sequence||row.logical!=event.logicalFrame
                            ||row.variable<0||row.ordinal<0;
                    });
                if(identityMismatch) {
                    failQueueLocked(QStringLiteral("派生样本身份与其原始报文 token 不一致。"),&failure);
                }
            } else if(event.kind==Event::Kind::DecodedFrame
                &&(!event.decodedBatch.rawRecord.isValid()
                    ||event.decodedBatch.rawRecord!=event.token
                    ||event.decodedBatch.logicalFrameOrdinal!=event.logicalFrame
                    ||event.decodedBatch.decodeGeneration!=event.generation)) {
                failQueueLocked(QStringLiteral("已解码帧身份与其原始报文 token 不一致。"),&failure);
            }
            if(failure.isEmpty()) {
                event.accountedBytes=eventBytes(event);
                if(int(queue_.size())>=maxQueuedEvents_||event.accountedBytes>maxQueuedBytes_
                    ||queuedBytes_>maxQueuedBytes_-event.accountedBytes) {
                    failQueueLocked(QStringLiteral("派生观测队列达到有界容量；原始记录继续，派生缓存已停止。"),&failure);
                } else {
                    queuedBytes_+=event.accountedBytes;peakBytes_=qMax(peakBytes_,queuedBytes_);
                    queue_.push_back(std::move(event));ready_.wakeOne();
                }
            }
        }
    }
    if(!failure.isEmpty())emit failed(failure);
    return failure.isEmpty();
}

void ObservationRecorder::packetStarted(const TelemetryRecordToken& token,
    quint64 decodeGeneration,const QString& source,const QString& channel,
    qint64 receiveNs,const QString& epoch)
{
    Event event;event.kind=Event::Kind::PacketStarted;event.token=token;
    event.generation=decodeGeneration;event.source=source;event.channel=channel;
    event.receiveNs=receiveNs;event.epoch=epoch;enqueue(std::move(event));
}

void ObservationRecorder::recordFrame(const TelemetryRecordToken& token,
    quint64 decodeGeneration,int logicalFrame,qint64 receiveNs,
    QVector<Observation> observations)
{
    if(observations.isEmpty())return;
    Event event;event.kind=Event::Kind::Frame;event.token=token;event.generation=decodeGeneration;
    event.logicalFrame=logicalFrame;event.receiveNs=receiveNs;event.observations=std::move(observations);
    enqueue(std::move(event));
}

void ObservationRecorder::recordDecodedFrame(const TelemetryRecordToken& token,
    quint64 decodeGeneration,int logicalFrame,qint64 receiveNs,TelemetryBatch decodedWireBatch)
{
    Event event;event.kind=Event::Kind::DecodedFrame;event.token=token;
    event.generation=decodeGeneration;event.logicalFrame=logicalFrame;event.receiveNs=receiveNs;
    event.decodedBatch=std::move(decodedWireBatch);enqueue(std::move(event));
}

void ObservationRecorder::packetProcessed(const TelemetryRecordToken& token,quint64 decodeGeneration)
{
    Event event;event.kind=Event::Kind::PacketComplete;event.token=token;
    event.generation=decodeGeneration;enqueue(std::move(event));
}

void ObservationRecorder::rawCommitted(const QString& session,qint64 committedUpper)
{
    if(session.isEmpty()||committedUpper<1)return;
    Event event;event.kind=Event::Kind::RawCommitted;event.token={session,committedUpper};event.upper=committedUpper;
    enqueue(std::move(event));
}

void ObservationRecorder::stop()
{
    QThread* thread=nullptr;
    {
        QMutexLocker lock(&mutex_);
        accepting_=false;stopRequested_=true;ready_.wakeAll();thread=worker_.get();
    }
    if(thread)thread->wait();
    worker_.reset();
    QMutexLocker lock(&mutex_);
    if(state_!=QStringLiteral("FAILED"))state_=QStringLiteral("STOPPED");
}

bool ObservationRecorder::isActive() const
{
    QMutexLocker lock(&mutex_);return state_==QStringLiteral("STARTING")||state_==QStringLiteral("RECORDING");
}

QJsonObject ObservationRecorder::status() const
{
    QMutexLocker lock(&mutex_);
    return {{QStringLiteral("state"),state_},{QStringLiteral("session_id"),session_},
        {QStringLiteral("error"),error_},{QStringLiteral("committed_upper"),QString::number(committedUpper_)},
        {QStringLiteral("processed_upper"),QString::number(processedUpper_)},
        {QStringLiteral("coverage_upper"),QString::number(coverageUpper_)},
        {QStringLiteral("stored_rows"),QString::number(storedRows_)},
        {QStringLiteral("written_batches"),QString::number(writtenBatches_)},
        {QStringLiteral("batch_write_ns"),QString::number(batchWriteNs_)},
        {QStringLiteral("state_index_enabled"),stateIndexEnabled_},
        {QStringLiteral("state_index_error"),stateIndexError_},
        {QStringLiteral("state_index_events_written"),QString::number(stateIndexEventsWritten_)},
        {QStringLiteral("state_index_blocks_written"),QString::number(stateIndexBlocksWritten_)},
        {QStringLiteral("state_index_rollups_written"),QString::number(stateIndexRollupsWritten_)},
        {QStringLiteral("state_index_payload_bytes_written"),QString::number(stateIndexBytesWritten_)},
        {QStringLiteral("state_index_build_ns"),QString::number(stateIndexBuildNs_)},
        {QStringLiteral("state_index_append_calls"),QString::number(stateIndexAppendCalls_)},
        {QStringLiteral("state_index_observations_indexed"),QString::number(stateIndexObservationsIndexed_)},
        {QStringLiteral("state_index_event_payload_reads"),QString::number(stateIndexEventPayloadReads_)},
        {QStringLiteral("state_index_event_payload_read_bytes"),QString::number(stateIndexEventPayloadReadBytes_)},
        {QStringLiteral("state_index_event_payload_decode_ns"),QString::number(stateIndexEventPayloadDecodeNs_)},
        {QStringLiteral("state_index_event_payload_encode_ns"),QString::number(stateIndexEventPayloadEncodeNs_)},
        {QStringLiteral("state_index_frontier_reads"),QString::number(stateIndexFrontierReads_)},
        {QStringLiteral("state_index_frontier_writes"),QString::number(stateIndexFrontierWrites_)},
        {QStringLiteral("state_index_rollup_rows_read"),QString::number(stateIndexRollupRowsRead_)},
        {QStringLiteral("state_index_rollup_payload_read_bytes"),QString::number(stateIndexRollupPayloadReadBytes_)},
        {QStringLiteral("state_index_rollup_decode_ns"),QString::number(stateIndexRollupDecodeNs_)},
        {QStringLiteral("state_index_rollup_payload_encode_ns"),QString::number(stateIndexRollupPayloadEncodeNs_)},
        {QStringLiteral("state_index_rollup_lookup_queries"),QString::number(stateIndexRollupLookupQueries_)},
        {QStringLiteral("state_index_rollup_inserts"),QString::number(stateIndexRollupInserts_)},
        {QStringLiteral("state_index_rollup_upserts"),QString::number(stateIndexRollupUpserts_)},
        {QStringLiteral("state_index_sql_statements"),QString::number(stateIndexSqlStatements_)},
        {QStringLiteral("state_index_sql_ns"),QString::number(stateIndexSqlNs_)},
        {QStringLiteral("queued_bytes"),QString::number(queuedBytes_)},
        {QStringLiteral("peak_queued_bytes"),QString::number(peakBytes_)}};
}

void ObservationRecorder::run(QString path,QString session,QString fingerprint,
    QVector<TelemetryDefinition> definitions,QVector<Variable> variables,
    quint64 generation,Backend backend)
{
    try {
        auto store=openObservationStore(path,backend);
        store->initialize(session,fingerprint,variables,{});
        const bool stateIndexEnabled=store->enableStateIndexForNewRecording();
        const auto stateIndexStatus=store->stateIndexStatistics();
        struct FormulaContext {
            explicit FormulaContext(const QVector<TelemetryDefinition>& definitions)
            {
                QString error;QStringList formulaErrors;
                if(!telemetry.initialize(definitions,&error)
                    ||!manager.configureFormulas(&formulaErrors)) {
                    if(error.isEmpty())error=formulaErrors.join(QLatin1Char('\n'));
                    HistorySql::fail(error);
                }
                QObject::connect(&manager,&TelemetryManager::batchAppliedDetailed,&manager,
                    [this](const TelemetryBatch& batch,qint64){effective=batch;},Qt::DirectConnection);
            }
            TelemetryStore telemetry;
            TelemetryManager manager{&telemetry};
            TelemetryBatch effective;
            qint64 domainKey=-1;
        };
        const auto publishWriteStats=[&] {
            const auto stats=store->statistics();
            QMutexLocker lock(&mutex_);
            storedRows_=stats.observations;
            writtenBatches_=stats.batches;
            batchWriteNs_=stats.writeNs;
            const auto stateStats=store->stateIndexStatistics();
            stateIndexEventsWritten_=stateStats.eventsWritten;
            stateIndexBlocksWritten_=stateStats.blocksWritten;
            stateIndexRollupsWritten_=stateStats.rollupsWritten;
            stateIndexBytesWritten_=stateStats.bytesWritten;
            stateIndexBuildNs_=stateStats.buildNs;
            stateIndexAppendCalls_=stateStats.appendCalls;
            stateIndexObservationsIndexed_=stateStats.observationsIndexed;
            stateIndexEventPayloadReads_=stateStats.eventPayloadReads;
            stateIndexEventPayloadReadBytes_=stateStats.eventPayloadReadBytes;
            stateIndexEventPayloadDecodeNs_=stateStats.eventPayloadDecodeNs;
            stateIndexEventPayloadEncodeNs_=stateStats.eventPayloadEncodeNs;
            stateIndexFrontierReads_=stateStats.frontierReads;
            stateIndexFrontierWrites_=stateStats.frontierWrites;
            stateIndexRollupRowsRead_=stateStats.rollupRowsRead;
            stateIndexRollupPayloadReadBytes_=stateStats.rollupPayloadReadBytes;
            stateIndexRollupDecodeNs_=stateStats.rollupDecodeNs;
            stateIndexRollupPayloadEncodeNs_=stateStats.rollupPayloadEncodeNs;
            stateIndexRollupLookupQueries_=stateStats.rollupLookupQueries;
            stateIndexRollupInserts_=stateStats.rollupInserts;
            stateIndexRollupUpserts_=stateStats.rollupUpserts;
            stateIndexSqlStatements_=stateStats.indexSqlStatements;
            stateIndexSqlNs_=stateStats.indexSqlNs;
            if(!stateStats.error.isEmpty())stateIndexError_=stateStats.error;
        };
        QHash<QString,qint64> domainKeys;
        for(const auto& domain:store->domains())
            domainKeys.insert(domainIdentity(domain),domain.key);
        {
            QMutexLocker lock(&mutex_);
            if(session_!=session||fingerprint_!=fingerprint)HistorySql::fail("recorder session changed during initialization");
            stateIndexEnabled_=stateIndexEnabled;
            if(!stateIndexStatus.error.isEmpty())stateIndexError_=stateIndexStatus.error;
            else if(backend!=Backend::SQLite&&!stateIndexEnabled_)
                stateIndexError_=QStringLiteral("状态索引仅支持生产 SQLite 后端。 ");
            initializedOk_=true;state_=QStringLiteral("RECORDING");initialized_.wakeAll();
        }
        emit stateChanged(QStringLiteral("RECORDING"));

        QMap<qint64,QVector<Observation>> pendingRows;
        QMap<qint64,qint64> pendingBytesBySequence;
        QSet<qint64> completedOutOfOrder;
        QHash<qint64,Domain> domainBySequence;
        QHash<QString,SourceClockState> sourceClocks;
        qint64 processedUpper=0,committedUpper=0,coverageUpper=0;
        qint64 pendingObservationCount=0,eventsSinceCommit=0;
        QSet<qint64> persistedDomains;
        for(const auto& domain:store->domains())persistedDomains.insert(domain.key);
        QHash<QString,qint64> variableKeys;
        for(const auto& variable:variables)variableKeys.insert(variable.id,variable.key);
        std::map<QString,std::unique_ptr<FormulaContext>> formulaContexts;

        auto commitReady=[&] {
            const qint64 target=qMin(processedUpper,committedUpper);
            if(target<=coverageUpper)return;

            qint64 rowsBeingCommitted=0;
            for(auto it=pendingRows.cbegin();it!=pendingRows.cend()&&it.key()<=target;++it)
                rowsBeingCommitted+=it.value().size();
            QVector<Observation> batch;batch.reserve(observationsPerWrite);
            for(auto it=pendingRows.begin();it!=pendingRows.end()&&it.key()<=target;++it) {
                auto& rows=it.value();
                for(auto& row:rows) {
                    if(!persistedDomains.contains(row.domain))
                        HistorySql::fail("observation references an unpersisted domain");
                    batch.append(std::move(row));
                    if(batch.size()>=observationsPerWrite) {
                        store->append(std::span<const Observation>(batch.constData(),size_t(batch.size())),target);
                        publishWriteStats();
                        batch.clear();
                    }
                }
            }
            if(!batch.isEmpty()) {
                store->append(std::span<const Observation>(batch.constData(),size_t(batch.size())),target);
                publishWriteStats();
            }
            store->markAllCoverage({coverageUpper+1,target},target);
            for(auto it=pendingRows.begin();it!=pendingRows.end()&&it.key()<=target;)it=pendingRows.erase(it);
            {
                QMutexLocker lock(&mutex_);
                for(auto it=pendingBytesBySequence.begin();it!=pendingBytesBySequence.end()&&it.key()<=target;) {
                    queuedBytes_=qMax<qint64>(0,queuedBytes_-it.value());it=pendingBytesBySequence.erase(it);
                }
                coverageUpper_=target;
            }
            pendingObservationCount=qMax<qint64>(0,pendingObservationCount-rowsBeingCommitted);
            coverageUpper=target;
        };

        for(;;) {
            Event event;bool haveEvent=false;
            {
                QMutexLocker lock(&mutex_);
                while(queue_.empty()&&!stopRequested_&&!faulted_)ready_.wait(&mutex_,100);
                if(faulted_)break;
                if(!queue_.empty()) {event=std::move(queue_.front());queue_.pop_front();haveEvent=true;}
                else if(stopRequested_)break;
            }
            if(!haveEvent)continue;
            ++eventsSinceCommit;
            if(event.token.sessionId!=session)continue;
            switch(event.kind) {
            case Event::Kind::PacketStarted: {
                const QString clockKey=event.source+QChar(0x1f)+event.channel;
                auto& clock=sourceClocks[clockKey];
                bool boundary=clock.hasPacket&&clock.epoch!=event.epoch;
                if(clock.hasPacket) {
                    const qint64 delta=event.receiveNs-clock.lastTimeNs;
                    const bool timeBoundary=delta<0||delta>clock.thresholdNs;
                    boundary=boundary||timeBoundary;
                    if(!timeBoundary&&delta>0&&clock.cadence.size()<64) {
                        clock.cadence.append(delta);
                        if(clock.cadence.size()==64) {
                            auto sorted=clock.cadence;std::sort(sorted.begin(),sorted.end());
                            clock.thresholdNs=qMax<qint64>(2000000000LL,sorted[32]*10);
                        }
                    }
                }
                if(boundary)++clock.segment;
                clock.epoch=event.epoch;clock.lastTimeNs=event.receiveNs;clock.hasPacket=true;
                Domain domain;domain.source=event.source;domain.channel=event.channel;
                domain.clock=clockKey;domain.segment=clock.segment;
                const QString identity=domainIdentity(domain);
                auto existing=domainKeys.constFind(identity);
                if(existing==domainKeys.cend()) {
                    domain.key=store->internDomain(domain);domainKeys.insert(identity,domain.key);
                } else domain.key=existing.value();
                persistedDomains.insert(domain.key);domainBySequence.insert(event.token.sequence,domain);
                auto& formula=formulaContexts[clockKey];
                if(!formula)formula=std::make_unique<FormulaContext>(definitions);
                else if(formula->domainKey!=domain.key) {
                    formula->telemetry.resetRuntimeValues();
                    QStringList formulaErrors;
                    if(!formula->manager.configureFormulas(&formulaErrors))
                        HistorySql::fail(formulaErrors.join(QLatin1Char('\n')));
                }
                formula->domainKey=domain.key;
                {QMutexLocker lock(&mutex_);queuedBytes_=qMax<qint64>(0,queuedBytes_-event.accountedBytes);}
                break;
            }
            case Event::Kind::Frame: {
                if(event.generation!=generation)HistorySql::fail("stale decoder generation entered live recorder");
                const auto domain=domainBySequence.constFind(event.token.sequence);
                if(domain==domainBySequence.cend())HistorySql::fail("live sample arrived before its raw packet boundary");
                auto& rows=pendingRows[event.token.sequence];
                for(auto& row:event.observations){row.domain=domain->key;rows.append(std::move(row));}
                pendingObservationCount+=event.observations.size();
                pendingBytesBySequence[event.token.sequence]+=event.accountedBytes;
                break;
            }
            case Event::Kind::DecodedFrame: {
                if(event.generation!=generation)HistorySql::fail("stale decoder generation entered live recorder");
                const auto domain=domainBySequence.constFind(event.token.sequence);
                if(domain==domainBySequence.cend())HistorySql::fail("live frame arrived before its raw packet boundary");
                const QString sourceKey=domain->source+QChar(0x1f)+domain->channel;
                const auto formulaIt=formulaContexts.find(sourceKey);
                if(formulaIt==formulaContexts.end()||formulaIt->second->domainKey!=domain->key)
                    HistorySql::fail("recording formula context does not match its raw source domain");
                auto& formula=*formulaIt->second;
                TelemetryBatch wire=event.decodedBatch;
                wire.timestampNs=event.receiveNs;
                wire.rawRecord=event.token;
                wire.logicalFrameOrdinal=event.logicalFrame;
                wire.decodeGeneration=event.generation;
                formula.effective={};formula.manager.applyBatch(wire);

                auto& rows=pendingRows[event.token.sequence];
                QSet<int> seen;
                rows.reserve(rows.size()+formula.effective.updates.size());
                for(const auto& update:formula.effective.updates) {
                    const int index=update.telemetryIndex;
                    if(index<0||index>=definitions.size()||seen.contains(index))continue;
                    seen.insert(index);
                    const auto& definition=definitions.at(index);
                    const auto key=variableKeys.constFind(definition.id);
                    if(key==variableKeys.cend())continue;
                    auto observation=observationFromRuntime(definition,formula.telemetry.runtimeValue(index),
                        key.value(),event.token.sequence,event.logicalFrame,0,event.receiveNs,domain->key);
                    observation.applicability=formula.effective.conditionApplicability.value(index,
                        TelemetryApplicability::Applicable);
                    if(observation.applicability==TelemetryApplicability::NotApplicable)continue;
                    rows.append(std::move(observation));
                    ++pendingObservationCount;
                }
                pendingBytesBySequence[event.token.sequence]+=event.accountedBytes;
                break;
            }
            case Event::Kind::PacketComplete: {
                const qint64 sequence=event.token.sequence;
                if(sequence>processedUpper)completedOutOfOrder.insert(sequence);
                while(completedOutOfOrder.remove(processedUpper+1))++processedUpper;
                domainBySequence.remove(sequence);
                {
                    QMutexLocker lock(&mutex_);processedUpper_=processedUpper;
                    queuedBytes_=qMax<qint64>(0,queuedBytes_-event.accountedBytes);
                }
                break;
            }
            case Event::Kind::RawCommitted:
                committedUpper=qMax(committedUpper,event.upper);
                {
                    QMutexLocker lock(&mutex_);committedUpper_=committedUpper;
                    queuedBytes_=qMax<qint64>(0,queuedBytes_-event.accountedBytes);
                }
                break;
            }
            // Commit all complete/committed sequences already ready in this
            // worker-queue cohort. This keeps the raw-commit gate unchanged
            // while avoiding one observation/index transaction per event when
            // the producer has already queued several packets.
            bool queueDrained=false;
            {
                QMutexLocker lock(&mutex_);
                queueDrained=queue_.empty()||stopRequested_||faulted_;
            }
            const bool readyRowsAvailable=qMin(processedUpper,committedUpper)>coverageUpper;
            if(queueDrained||(readyRowsAvailable&&pendingObservationCount>=observationsPerWrite)
                ||eventsSinceCommit>=observationsPerWrite) {
                commitReady();eventsSinceCommit=0;
            }
        }
        commitReady();
        store->checkpoint();
        const auto totals=store->statistics();
        QString finalState;
        {
            QMutexLocker lock(&mutex_);
            storedRows_=totals.observations;
            if(!faulted_)state_=QStringLiteral("STOPPED");
            finalState=state_;initialized_.wakeAll();
        }
        emit stateChanged(finalState);
    } catch(const std::exception& exception) {
        const QString message=QString::fromUtf8(exception.what());
        {
            QMutexLocker lock(&mutex_);
            faulted_=true;accepting_=false;stopRequested_=true;state_=QStringLiteral("FAILED");error_=message;
            if(message.contains(QStringLiteral("State transition index"))
                ||message.contains(QStringLiteral("coverage invalidation failed")))
                stateIndexError_=message;
            initializedOk_=false;initialized_.wakeAll();ready_.wakeAll();
        }
        emit failed(message);emit stateChanged(QStringLiteral("FAILED"));
    }
}

} // namespace VtmHistory
