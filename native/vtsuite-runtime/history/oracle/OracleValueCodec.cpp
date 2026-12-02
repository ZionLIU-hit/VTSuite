#include "OracleValueCodec.h"
#include <QtEndian>
#include <stdexcept>

namespace VtmOracle {
namespace {
[[noreturn]] void fail(const char* message) { throw std::runtime_error(message); }
}

QByteArray encodeValue(const VtmHistory::Value& value)
{
    using VtmHistory::ValueKind;
    switch (value.kind) {
    case ValueKind::Null:
        return {};
    case ValueKind::Array:
        return value.array;
    case ValueKind::Signed:
    case ValueKind::Unsigned:
    case ValueKind::Real: {
        QByteArray bytes(8, Qt::Uninitialized);
        qToLittleEndian<quint64>(value.bits, bytes.data());
        return bytes;
    }
    }
    fail("Invalid Oracle typed value kind.");
}

VtmHistory::Value decodeValue(VtmHistory::ValueKind kind, const QByteArray& bytes)
{
    using VtmHistory::ValueKind;
    VtmHistory::Value value;
    value.kind = kind;
    switch (kind) {
    case ValueKind::Null:
        if (!bytes.isEmpty()) fail("Unexpected payload for null Oracle value.");
        break;
    case ValueKind::Array:
        value.array = bytes;
        break;
    case ValueKind::Signed:
    case ValueKind::Unsigned:
    case ValueKind::Real:
        if (bytes.size() != 8) fail("Invalid Oracle scalar value length.");
        value.bits = qFromLittleEndian<quint64>(bytes.constData());
        break;
    default:
        fail("Unknown Oracle typed value kind.");
    }
    return value;
}
}
