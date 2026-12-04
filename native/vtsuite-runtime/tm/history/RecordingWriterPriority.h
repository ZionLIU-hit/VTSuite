#pragma once

#include "HistoryCacheCoordinator.h"
#include <QHash>
#include <QMutex>
#include <QWaitCondition>
#include <memory>
#include <utility>

namespace HistorySql {

// SQLite still arbitrates with other processes. This turn only decides which
// local writer may begin its next transaction on the same recording file.
class RecordingWriterPriority
{
    struct State {
        QMutex mutex;
        QWaitCondition changed;
        int rawWaiters=0;
        bool writing=false;
    };

public:
    class Turn
    {
    public:
        Turn(std::shared_ptr<State> state,bool raw) : state_(std::move(state))
        {
            if(!state_)return;
            QMutexLocker lock(&state_->mutex);
            if(raw)++state_->rawWaiters;
            while(state_->writing||(!raw&&state_->rawWaiters>0))
                state_->changed.wait(&state_->mutex);
            if(raw)--state_->rawWaiters;
            state_->writing=true;
        }

        ~Turn()
        {
            if(!state_)return;
            QMutexLocker lock(&state_->mutex);
            state_->writing=false;
            state_->changed.wakeAll();
        }

        Turn(const Turn&)=delete;
        Turn& operator=(const Turn&)=delete;

    private:
        std::shared_ptr<State> state_;
    };

    explicit RecordingWriterPriority(const QString& path,bool enabled=true)
    {
        if(!enabled)return;
        QString key=HistoryCacheCoordinator::canonicalFile(path);
#ifdef Q_OS_WIN
        key=key.toCaseFolded();
#endif
        static QMutex mutex;
        static QHash<QString,std::weak_ptr<State>> recordings;
        QMutexLocker lock(&mutex);
        for(auto it=recordings.begin();it!=recordings.end();) {
            if(it.value().expired())it=recordings.erase(it);
            else ++it;
        }
        state_=recordings.value(key).lock();
        if(!state_) {
            state_=std::make_shared<State>();
            recordings.insert(key,state_);
        }
    }

    Turn acquire(bool raw=false) const { return Turn(state_,raw); }

private:
    std::shared_ptr<State> state_;
};

} // namespace HistorySql
