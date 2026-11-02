#pragma once
#include "PacketIdentifierValue.h"
#include <QByteArray>
#include <QJsonArray>
#include <QJsonObject>
#include <QVector>
#include <limits>
#include <algorithm>

// Packet boundaries are configuration, shared by socket reception and history.
// The two supported transport envelopes carry lengths, never fixed frame sizes.
class ProtocolDatagramFraming {
public:
    static QJsonObject normalizedModel(QJsonObject model) {
        if (model.isEmpty()) return model;
        bool hasLengthRule=false;
        QJsonArray templates = model.value("templates").toArray();
        for (int i=0;i<templates.size();++i) {
            QJsonObject t=templates[i].toObject();
            QJsonArray fields=t.value("fields").toArray();
            bool primary=false, dynamics=false;
            for (const auto& v:fields) {
                const auto f=v.toObject();
                if(f.value("role")=="packet_identifier") {
                    primary |= f.value("startBit").toInt()==0 && f.value("width").toInt()==16;
                    dynamics |= f.value("startBit").toInt()==32 && f.value("width").toInt()==32;
                }
            }
            for(int j=0;j<fields.size();++j) {
                auto f=fields[j].toObject();
                if(f.value("role")!="packet_length")continue;
                const QString interpretation=f.value("lengthInterpretation").toString();
                if(interpretation.isEmpty() || interpretation=="pending_real_packet_validation") {
                    if(primary && f.value("startBit").toInt()==32 && f.value("width").toInt()==16) {
                        f.insert("lengthInterpretation", "data_bytes_minus_one");
                    } else if(dynamics && f.value("startBit").toInt()==64 && f.value("width").toInt()==32
                        && (interpretation=="pending_real_packet_validation" || t.value("name")==QString::fromUtf8("旧协议兼容模板"))) {
                        f.insert("lengthInterpretation", "frame_bytes");
                        f.insert("byteOrder", "LittleEndian");
                    }
                }
                hasLengthRule |= f.value("lengthInterpretation")=="frame_bytes"
                    || f.value("lengthInterpretation")=="data_bytes_minus_one";
                fields[j]=f;
            }
            t.insert("fields",fields);templates[i]=t;
        }
        if (!model.contains("datagramFraming"))
            model.insert("datagramFraming", QJsonObject{{"lengthPrefix16", hasLengthRule}, {"markerLength32", hasLengthRule},
                {"concatenatedPackets",hasLengthRule},{"trailingZeroPaddingBytes",hasLengthRule?2:0}});
        model.insert("templates",templates);return model;
    }
    void configure(const QJsonObject& input) {
        layouts_.clear();
        const auto model=normalizedModel(input);
        const auto transport=model.value("datagramFraming").toObject();
        prefix16_=transport.value("lengthPrefix16").toBool(!model.isEmpty());
        marker32_=transport.value("markerLength32").toBool(!model.isEmpty());
        concatenated_=transport.value("concatenatedPackets").toBool(false);
        padding_=transport.value("trailingZeroPaddingBytes").toInt(0);
        const auto packets=model.value("packets").toArray();
        for(const auto& tv:model.value("templates").toArray()) {
            const auto t=tv.toObject();Layout layout;QString identifier;
            for(const auto& fv:t.value("fields").toArray()) {
                const auto f=fv.toObject();const int start=f.value("startBit").toInt(),width=f.value("width").toInt();
                if(f.value("role")=="packet_identifier" && start%8==0 && width%8==0) {
                    layout.idOffset=start/8;layout.idBytes=width/8;identifier=f.value("id").toString();
                    layout.idLittle=f.value("byteOrder")=="LittleEndian";
                }
                if(f.value("role")!="packet_length" || start%8 || width%8 || width>32)continue;
                const auto interpretation=f.value("lengthInterpretation").toString();
                if(interpretation!="frame_bytes" && interpretation!="data_bytes_minus_one")continue;
                layout.offset=start/8;layout.bytes=width/8;
                layout.little=f.value("byteOrder")=="LittleEndian";
                layout.adjustment=interpretation=="data_bytes_minus_one"
                    ? layout.offset+layout.bytes+1:0;
            }
            if(layout.bytes<=0 || layout.idBytes<=0)continue;
            for(const auto& pv:packets) {
                const auto p=pv.toObject();if(p.value("templateId")!=t.value("id"))continue;
                for(const auto& mv:p.value("match").toArray()) {
                    const auto m=mv.toObject();if(m.value("fieldId").toString()!=identifier)continue;
                    // Reuse the same lossless identifier parser as the decoder.
                    QByteArray value;
                    if(PacketIdentifierValue::parse(m.value("value"),layout.idBytes*8,&value))layout.identifiers.append(value);
                }
            }
            layouts_.append(layout);
        }
    }
    bool lengthPrefix16() const {return prefix16_;}
    bool markerLength32() const {return marker32_;}
    bool concatenatedPackets() const {return concatenated_;}
    int trailingZeroPaddingBytes() const {return padding_;}
    // Zero means no known rule; a negative value means a matched identifier
    // has a missing/invalid length or conflicting configured boundaries.
    // Unknown identifiers may still be bounded inside a validated aggregate.
    int packetLength(const QByteArray& data,int offset=0,bool allowUnknown=false) const {
        if(allowUnknown) {
            const int known=packetLength(data,offset,false);
            if(known)return known;
        }
        int result=0;
        for(const auto& l:layouts_) {
            if(offset+l.idOffset+l.idBytes>data.size())continue;
            QByteArray id=data.mid(offset+l.idOffset,l.idBytes);
            if(l.idLittle)std::reverse(id.begin(),id.end());
            if(!allowUnknown && !l.identifiers.contains(id))continue;
            if(offset+l.offset+l.bytes>data.size()) {
                if(!allowUnknown)return -1;
                continue;
            }
            quint64 value=0;
            for(int j=0;j<l.bytes;++j) {
                const int index=l.little?l.bytes-1-j:j;
                value=(value<<8)|quint8(data[offset+l.offset+index]);
            }
            value+=l.adjustment;
            if(value<quint64(qMax(l.offset+l.bytes,l.idOffset+l.idBytes)) || value>std::numeric_limits<int>::max()) {
                if(!allowUnknown)return -1;
                continue;
            }
            if(allowUnknown && value>quint64(data.size()-offset))continue;
            if(result && result!=int(value))return allowUnknown?0:-1;
            result=int(value);
        }
        return result;
    }
private:
    struct Layout {int offset=0,bytes=0,adjustment=0,idOffset=0,idBytes=0;bool little=false,idLittle=false;QVector<QByteArray> identifiers;};
    QVector<Layout> layouts_;
    bool prefix16_=false,marker32_=false;
    bool concatenated_=false;
    int padding_=0;
};
