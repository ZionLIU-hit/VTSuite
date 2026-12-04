#pragma once

#include <QByteArray>
#include <QJsonArray>
#include <QJsonDocument>
#include <QString>
#include <QStringList>
#include <algorithm>

namespace HistoryChannelIdentity {

inline QString canonicalIdentity(const QString& channelId,QStringList protocolSourceIds,
                                 bool dynamicsTraffic)
{
    protocolSourceIds.removeAll(QString{});
    protocolSourceIds.removeDuplicates();
    std::sort(protocolSourceIds.begin(),protocolSourceIds.end());
    if (protocolSourceIds.isEmpty()
        && (!dynamicsTraffic || channelId == QStringLiteral("dynamics")))
        return channelId;
    const QJsonArray sources=[&] {
        QJsonArray values;
        for(const auto& source:protocolSourceIds)values.append(source);
        return values;
    }();
    const QJsonArray identity{channelId,sources,dynamicsTraffic};
    const QByteArray json=QJsonDocument(identity).toJson(QJsonDocument::Compact);
    return QStringLiteral("vtm1:")
        +QString::fromLatin1(json.toBase64(QByteArray::Base64UrlEncoding
                                          |QByteArray::OmitTrailingEquals));
}

inline QString encode(const QString& channelId,const QStringList& protocolSourceIds,
                      bool dynamicsTraffic=false)
{
    return canonicalIdentity(channelId,protocolSourceIds,dynamicsTraffic);
}

inline QString encode(const QString& channelId, const QString& protocolSourceId,
                      bool dynamicsTraffic = false)
{
    return canonicalIdentity(channelId,protocolSourceId.isEmpty()
        ?QStringList{}:QStringList{protocolSourceId},dynamicsTraffic);
}

inline bool parse(const QString& value,QString* channelId,QStringList* protocolSourceIds,
                  bool* dynamicsTraffic=nullptr)
{
    if(!channelId||!protocolSourceIds)return false;
    if(!value.startsWith(QStringLiteral("vtm1:"))) {
        *channelId=value;protocolSourceIds->clear();
        if(dynamicsTraffic)*dynamicsTraffic=value==QStringLiteral("dynamics");
        return true;
    }
    const QByteArray json=QByteArray::fromBase64(value.mid(5).toLatin1(),
        QByteArray::Base64UrlEncoding);
    const QJsonDocument document=QJsonDocument::fromJson(json);
    if(!document.isArray()||(document.array().size()!=2&&document.array().size()!=3)
        ||!document.array().at(0).isString())return false;
    const auto identity=document.array();
    QStringList sources;
    bool dynamics=*channelId==QStringLiteral("dynamics");
    if(identity.at(1).isString()) {
        // Read the previous [channel, source, dynamics] encoding.
        const auto source=identity.at(1).toString();
        if(!source.isEmpty())sources.append(source);
        if(identity.size()==3) {
            if(!identity.at(2).isBool())return false;
            dynamics=identity.at(2).toBool();
        }
    } else if(identity.at(1).isArray()&&identity.size()==3
        &&identity.at(2).isBool()) {
        for(const auto& item:identity.at(1).toArray()) {
            if(!item.isString()||item.toString().isEmpty())return false;
            sources.append(item.toString());
        }
        if(sources.isEmpty())return false;
        auto sorted=sources;sorted.removeDuplicates();std::sort(sorted.begin(),sorted.end());
        if(sorted.size()!=sources.size()||sorted!=sources)return false;
        dynamics=identity.at(2).toBool();
    } else return false;
    *channelId=identity.at(0).toString();
    if(channelId->isEmpty())return false;
    *protocolSourceIds=sources;
    if(dynamicsTraffic)*dynamicsTraffic=dynamics;
    return true;
}

inline bool parse(const QString& value,QString* channelId,QString* protocolSourceId,
                  bool* dynamicsTraffic=nullptr)
{
    if(!protocolSourceId)return false;
    QStringList sources;
    bool dynamics=false;
    if(!parse(value,channelId,&sources,&dynamics))return false;
    if(sources.size()>1)return false;
    *protocolSourceId=sources.isEmpty()?QString{}:sources.first();
    if(dynamicsTraffic)*dynamicsTraffic=dynamics;
    return true;
}

inline QString baseChannel(const QString& value)
{
    QString channel;QStringList sources;
    return parse(value,&channel,&sources)?channel:value;
}

inline QString protocolSource(const QString& value)
{
    QString channel;QStringList sources;
    return parse(value,&channel,&sources)&&sources.size()==1?sources.first():QString{};
}

inline bool isDynamics(const QString& value)
{
    QString channel;QStringList sources;
    bool dynamics = false;
    return parse(value,&channel,&sources,&dynamics)&&dynamics;
}

} // namespace HistoryChannelIdentity
