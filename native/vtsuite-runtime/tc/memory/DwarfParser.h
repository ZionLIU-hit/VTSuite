#pragma once

#include "memory/ArrayDimension.h"

#include <QByteArray>
#include <QHash>
#include <QList>
#include <QString>
#include <QtGlobal>

namespace vtc::memory_internal {

struct DwarfAttr {
    enum Kind { None, Unsigned, Signed, String, Bytes, Reference } kind{None};
    quint64 number{0};
    qint64 signedNumber{0};
    int bitWidth{0};
    QString string;
    QByteArray bytes;
    bool referenceIsInfo{true};
};

struct DwarfNode {
    quint64 offset{0};
    quint64 tag{0};
    bool isInfo{true};
    int parent{-1};
    int unitIndex{-1};
    QHash<quint64, DwarfAttr> attributes;
    QList<int> children;
};

struct DwarfUnit {
    QString sourceFile;
    QString producer;
    quint64 language{0};
    quint8 addressSize{0};
    bool defaultColumnMajor{false};
};

struct DwarfTypeInfo {
    QString kind;
    QString name;
    QString scalarKind;
    QString scalarName;
    quint64 size{0};
    // Canonical non-array element after flattening typedefs and dimensions.
    int scalarNode{-1};
    bool readOnly{false};
    quint64 scalarSize{0};
    quint64 arrayElementCount{0};
    quint64 arrayElementSize{0};
    QList<ArrayDimension> dimensions;
};

class DwarfImage {
public:
    QList<DwarfNode> nodes;
    QHash<quint64, int> byOffset;
    QList<DwarfUnit> units;

    bool parse(const QString &path, QString *error);

    QString attrString(const DwarfNode &node, quint64 name) const;
    quint64 attrNumber(const DwarfNode &node, quint64 name,
                       quint64 fallback = 0) const;
    qint64 attrSignedNumber(const DwarfNode &node, quint64 name,
                            qint64 fallback = 0) const;
    bool has(const DwarfNode &node, quint64 name) const;
    int refNode(const DwarfNode &node, quint64 name) const;
    DwarfTypeInfo typeInfo(int nodeIndex) const;
};

quint64 dwarfNodeKey(quint64 offset, bool isInfo);

} // namespace vtc::memory_internal
