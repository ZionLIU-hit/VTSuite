#include "protocol/LegacyFrameDecoder.h"
#include "protocol/BitFieldCodec.h"
#include <algorithm>
#include <bit>

// Worker-local compiled execution of the existing normalized packet conditions.
// No protocol or sample is persisted here. Unsupported numeric forms keep the
// formal decimal/enum evaluator, including its exact Unknown semantics.
struct LegacyFrameDecoder::QueryExecution {
    struct Integer { bool negative=false; quint64 magnitude=0; };
    struct Node {
        enum Kind { All, Any, Compare } kind=All;
        enum Operation { Equal, NotEqual, Less, LessEqual, Greater, GreaterEqual } operation=Equal;
        const Record* record=nullptr;
        Integer expected;
        QVector<int> children;
    };
    struct Condition {
        QVector<Node> nodes;
        bool compiled=false;
        quint64 packet=0;
        ProtocolCondition::Truth truth=ProtocolCondition::Truth::Unknown;
    };
    struct Field { QVector<int> offsets; bool contiguous=false; };
    QHash<const QJsonObject*, Condition> conditions;
    QHash<const Record*, Field> fields;
    quint64 packet=0;
    bool udpLogging=qEnvironmentVariableIsSet("VTMONITOR_UDP_PARSE_LOG");
    bool dynamicsLogging=qEnvironmentVariableIsSet("VTMONITOR_DYNAMICS_PARSE_LOG");

    static bool integer(QString text, Integer* result) {
        text=text.trimmed();
        if(text.startsWith('-')){result->negative=true;text.remove(0,1);}
        else if(text.startsWith('+'))text.remove(0,1);
        if(text.isEmpty())return false;
        for(const QChar ch:text)if(ch<'0'||ch>'9')return false;
        bool ok=false;result->magnitude=text.toULongLong(&ok,10);
        if(!result->magnitude)result->negative=false;
        return ok;
    }
    static int compile(Condition& out,const QJsonObject& input,const QHash<QString,Record>& dependencies) {
        Node node;
        if(input.value("kind").toString()=="criterion") {
            node.kind=Node::Compare;
            const auto found=dependencies.constFind(input.value("telemetryId").toString());
            if(found==dependencies.cend()||found->elementCount!=1||found->bitCount<=0||found->bitCount>64
                ||found->inputKind==InputKind::Float32||found->inputKind==InputKind::Float64)return -1;
            node.record=&found.value();
            if(!integer(input.value("value").toString(),&node.expected))return -1;
            const auto op=input.value("operator").toString();
            if(op=="=")node.operation=Node::Equal;else if(op=="!=")node.operation=Node::NotEqual;
            else if(op=="<")node.operation=Node::Less;else if(op=="<=")node.operation=Node::LessEqual;
            else if(op==">")node.operation=Node::Greater;else if(op==">=")node.operation=Node::GreaterEqual;
            else return -1;
        } else {
            node.kind=input.value("kind").toString()=="all"?Node::All:Node::Any;
            for(const auto& child:input.value("children").toArray()) {
                const int index=compile(out,child.toObject(),dependencies);
                if(index<0)return -1;
                node.children.append(index);
            }
        }
        out.nodes.append(std::move(node));return out.nodes.size()-1;
    }
    void addCondition(const QJsonObject& condition,const QHash<QString,Record>& dependencies) {
        if(condition.isEmpty()||conditions.contains(&condition))return;
        Condition compiled;compiled.compiled=compile(compiled,condition,dependencies)>=0;
        conditions.insert(&condition,std::move(compiled));
    }
    void addField(const Record& record) {
        if(fields.contains(&record))return;
        Field field;for(const auto& position:record.positions)field.offsets.append(position.byte);
        std::sort(field.offsets.begin(),field.offsets.end());
        field.offsets.erase(std::unique(field.offsets.begin(),field.offsets.end()),field.offsets.end());
        field.contiguous=!field.offsets.isEmpty()&&field.offsets.last()-field.offsets.first()+1==field.offsets.size();
        fields.insert(&record,std::move(field));
    }
    void addRoute(const Route& route) {
        addCondition(route.packetCondition,route.conditionDependencies);
        for(const auto& record:route.records){addField(record);addCondition(record.decodeCondition,route.conditionDependencies);}
        for(const auto& record:route.fallbackSharedRecords){addField(record);addCondition(record.decodeCondition,route.conditionDependencies);}
        for(const auto& record:route.conditionDependencies)addField(record);
    }
    static ProtocolCondition::Truth evaluate(const QVector<Node>& nodes,int index,const QByteArray& payload) {
        using Truth=ProtocolCondition::Truth;
        const auto& node=nodes[index];
        if(node.kind!=Node::Compare) {
            bool unknown=false;
            for(int child:node.children) {
                const auto truth=evaluate(nodes,child,payload);
                if(node.kind==Node::All&&truth==Truth::False)return Truth::False;
                if(node.kind==Node::Any&&truth==Truth::True)return Truth::True;
                unknown|=truth==Truth::Unknown;
            }
            return unknown?Truth::Unknown:node.kind==Node::All?Truth::True:Truth::False;
        }
        const auto& record=*node.record;bool ok=false;
        quint64 raw=extractBits(payload,record,&ok);if(!ok)return Truth::Unknown;
        if(record.logicalBitField&&!record.positionsSelectLogicalBits) {
            const auto bytes=sourceBytes(payload,record,&ok);
            if(!ok||!BitFieldCodec::extract(bytes,record.endianness,record.bitNumbering,
                    record.bitOffset,record.bitWidth,&raw,nullptr))return Truth::Unknown;
        }
        Integer actual;
        const int width=record.positionsSelectLogicalBits?record.bitCount:record.bitWidth;
        if(record.logicalBitField&&record.signedBitField) {
            if(width<=0||width>64)return Truth::Unknown;
            const qint64 value=BitFieldCodec::signExtend(raw,width);
            actual.negative=value<0;actual.magnitude=value<0?quint64(-(value+1))+1:quint64(value);
        } else if(record.inputKind==InputKind::SignedInteger) {
            const qint64 value=BitFieldCodec::signExtend(raw,record.bitCount);
            actual.negative=value<0;actual.magnitude=value<0?quint64(-(value+1))+1:quint64(value);
        } else actual.magnitude=raw;
        int comparison=actual.negative!=node.expected.negative?(actual.negative?-1:1)
            :actual.magnitude==node.expected.magnitude?0:actual.magnitude<node.expected.magnitude?-1:1;
        if(actual.negative&&node.expected.negative)comparison=-comparison;
        bool matched=false;
        switch(node.operation) {
        case Node::Equal:matched=comparison==0;break;case Node::NotEqual:matched=comparison!=0;break;
        case Node::Less:matched=comparison<0;break;case Node::LessEqual:matched=comparison<=0;break;
        case Node::Greater:matched=comparison>0;break;case Node::GreaterEqual:matched=comparison>=0;break;
        }
        return matched?Truth::True:Truth::False;
    }
};

void LegacyFrameDecoder::prepareHistoryQueryExecution() {
    auto execution=std::make_shared<QueryExecution>();
    for(const auto& route:std::as_const(routes_))execution->addRoute(route);
    for(const auto& route:std::as_const(canonicalRoutes_))execution->addRoute(route.decode);
    for(const auto& record:std::as_const(directRecords_)) {
        execution->addField(record);execution->addCondition(record.decodeCondition,directConditionDependencies_);
    }
    queryExecution_=std::move(execution);
}
void LegacyFrameDecoder::beginQueryPacket() const { if(queryExecution_)++queryExecution_->packet; }
bool LegacyFrameDecoder::queryParseLogging(bool dynamics) const {
    if(queryExecution_)return dynamics?queryExecution_->dynamicsLogging:queryExecution_->udpLogging;
    return qEnvironmentVariableIsSet(dynamics?"VTMONITOR_DYNAMICS_PARSE_LOG":"VTMONITOR_UDP_PARSE_LOG");
}
ProtocolCondition::Truth LegacyFrameDecoder::queryCondition(const QJsonObject& condition,
        const QHash<QString,Record>& dependencies,const QByteArray& payload) const {
    if(!queryExecution_)return evaluateCondition(condition,dependencies,payload);
    auto entry=queryExecution_->conditions.find(&condition);
    if(entry==queryExecution_->conditions.end())return evaluateCondition(condition,dependencies,payload);
    if(entry->packet!=queryExecution_->packet) {
        entry->truth=entry->compiled?QueryExecution::evaluate(entry->nodes,entry->nodes.size()-1,payload)
            :evaluateCondition(condition,dependencies,payload);
        entry->packet=queryExecution_->packet;
    }
    return entry->truth;
}
QByteArray LegacyFrameDecoder::queryPayload(const QByteArray& packet,qsizetype offset) const {
    if(!queryExecution_||offset<0||offset>packet.size())return packet.mid(offset);
    // Borrowed only inside the synchronous decode call. HistoryPreparedData
    // retains the original owning packet until field extraction finishes.
    return QByteArray::fromRawData(packet.constData()+offset,packet.size()-offset);
}
QByteArray LegacyFrameDecoder::querySourceBytes(const QByteArray& payload,const Record& record,bool* ok) const {
    if(!queryExecution_)return sourceBytes(payload,record,ok);
    const auto field=queryExecution_->fields.constFind(&record);
    if(field==queryExecution_->fields.cend())return sourceBytes(payload,record,ok);
    if(!field->offsets.isEmpty()&&(field->offsets.first()<0||field->offsets.last()>=payload.size())) {
        if(ok)*ok=false;return {};
    }
    if(ok)*ok=true;
    // Updates outlive the borrowed payload. Always own these evidence bytes,
    // including a field that spans the complete payload (mid() may share it).
    if(field->contiguous)return QByteArray(payload.constData()+field->offsets.first(),field->offsets.size());
    QByteArray bytes;bytes.reserve(field->offsets.size());
    for(int offset:field->offsets)bytes.append(payload.at(offset));return bytes;
}
