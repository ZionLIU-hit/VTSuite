#pragma once

#include "memory/ArrayDimension.h"
#include "core/CommandCore.h"

#include <QJsonArray>
#include <QDateTime>
#include <QJsonObject>
#include <QObject>
#include <QStringList>

namespace vtc {

struct FirmwareIdentity {
    QString firmwareName;
    QString firmwareVersion;
    QString fileName;
    QString originalFilePath;
    QString sha256;
    QString buildId;
    QString architecture;
    QString endianness{"little"};
    qint64 fileSize{0};
    QDateTime importTime;
    int symbolCount{0};
    QString parseStatus;

    QJsonObject toJson() const;
    static FirmwareIdentity fromJson(const QJsonObject &json);
};

struct SymbolDescriptor {
    qint64 id{0};
    qint64 firmwareId{0};
    QString name;
    QString qualifiedName;
    quint64 address{0};
    quint64 size{0};
    QString type;
    QString typeName;
    QString scope;
    QString sourceFile;
    bool fixedAddress{false};
    bool readable{true};
    bool writable{false};
    QString parentSymbol;
    quint64 memberOffset{0};
    int arrayLength{0};
    int arrayElementSize{0};
    quint64 arrayElementCount{0};
    QList<ArrayDimension> arrayDimensions;
    QList<qint64> arrayIndices;
    QString status;

    QJsonObject toJson() const;
    static SymbolDescriptor fromJson(const QJsonObject &json);
};

// Keep just one result set. Qt shares the immutable symbol table, so even
// a forced reparse of identical bytes invalidates the old row numbers.
class SymbolSearch {
public:
    const QList<qsizetype> &find(const QList<SymbolDescriptor> &symbols, const QString &query);
private:
    QList<SymbolDescriptor> table_;
    QString query_;
    QList<qsizetype> rows_;
};

enum class MemoryOperationType { Write, Dump };

struct MemoryOperation {
    MemoryOperationType operationType{MemoryOperationType::Write};
    QString firmwareSha256;
    qint64 symbolId{0};
    QString symbolName;
    quint64 resolvedAddress{0};
    QString dataType;
    quint64 symbolSize{0};
    QString writeValue;
    QByteArray encodedData;
    quint64 dumpLength{0};
    QString status{"正常"};
    QString error;
};

// Semantic memory-write input used by the External API batch boundary.  The
// request intentionally contains Symbol identity and values only; address
// resolution and scalar encoding remain owned by MemorySymbolService.
struct MemoryWriteOperationRequest {
    QString firmwareSha256;
    qint64 symbolId{0};
    QString qualifiedName;
    int elementCount{1};
    QJsonArray values;
};

struct GeneratedMemoryCommand {
    QString commandId;
    QJsonObject parameters;
    QString description;
};

class MemorySymbolService final : public QObject {
    Q_OBJECT
public:
    explicit MemorySymbolService(QObject *parent = nullptr);

    static QString parserVersion();
    // The caller supplies a model-specific directory. Explicit lookups of
    // another registered file use an empty directory and never write a cache.
    static QString cacheFileName();
    bool importFirmware(const QString &path, const QString &cacheRoot, bool force,
                        QString *error = nullptr);
    // Applies a completed import on the owning/UI thread. Parsing and cache
    // I/O may be performed by a worker service, but QObject state and signals
    // remain confined to this service's thread.
    void adoptFirmware(const FirmwareIdentity &firmware,
                       const QList<SymbolDescriptor> &symbols,
                       int cacheHits = 0, int parseCount = 0);
    // Explicit address mode has no firmware identity or symbols. It reuses
    // the same physical-command splitter after scalar bytes are validated.
    static QByteArray encodeAddressScalar(const QString &type, const QString &value, const QString &byteOrder, QString *error);
    void adoptAddressOperations(QList<MemoryOperation> operations, QString byteOrder);
    bool hasFirmware() const { return firmware_.sha256.size() == 64; }
    const FirmwareIdentity &firmware() const { return firmware_; }
    const QList<SymbolDescriptor> &symbols() const { return symbols_; }
    QList<SymbolDescriptor> searchSymbols(const QString &query, bool fuzzy = true) const;

    QList<MemoryOperation> &operations() { return operations_; }
    const QList<MemoryOperation> &operations() const { return operations_; }
    bool addWriteOperation(qint64 symbolId, QString *error = nullptr);
    bool addDumpOperation(qint64 symbolId, QString *error = nullptr);
    bool removeOperation(int row);
    void clearOperations() { operations_.clear(); emit operationsChanged(); }
    bool updateWriteValue(int row, const QString &value, QString *error = nullptr);
    bool updateDumpLength(int row, quint64 length, QString *error = nullptr);
    bool rebind(QString *error = nullptr);
    bool validate(QString *error = nullptr) const;
    QList<GeneratedMemoryCommand> generateCommands(const CommandCatalog &catalog,
                                                   QString *error = nullptr) const;
    bool validateFor(MemoryOperationType type, QString *error = nullptr) const;
    QList<GeneratedMemoryCommand> generateCommandsForType(const CommandCatalog &catalog,
                                                          MemoryOperationType type,
                                                          QString *error = nullptr) const;
    QList<GeneratedMemoryCommand> generateCommandsForType(const CommandCatalog &catalog,
                                                           MemoryOperationType type,
                                                           const QString &commandId,
                                                           QString *error = nullptr,
                                                           QJsonObject *resolution = nullptr) const;
    // Compiles every currently selected dump operation as one logical group.
    // Ranges are sorted, overlapping/adjacent ranges are merged, and the
    // merged ranges are split to the dump_length field's representable limit.
    // operationIndices parallels the generated command list and maps each
    // physical packet back to the original operations_ rows it covers.
    QList<GeneratedMemoryCommand> generateBatchDumpCommands(
        const CommandCatalog &catalog,
        const QString &commandId = {},
        QList<QList<int>> *operationIndices = nullptr,
        QJsonObject *resolution = nullptr,
        int *errorOperationIndex = nullptr,
        QString *error = nullptr) const;
    // Expands semantic batch rows into the existing scalar MemoryOperation
    // representation and reuses generateCommandsForType for each physical
    // packet.  operationIndices, when requested, parallels the generated
    // command list and records the logical row(s) represented by each packet.
    // This method deliberately leaves the legacy single-operation generator's
    // fixed-count overflow behavior unchanged.
    QList<GeneratedMemoryCommand> generateBatchWriteCommands(
        const CommandCatalog &catalog,
        const QList<MemoryWriteOperationRequest> &requests,
        const QString &commandId = {},
        QList<QList<int>> *operationIndices = nullptr,
        QJsonObject *resolution = nullptr,
        int *errorOperationIndex = nullptr,
        QString *error = nullptr) const;
    int cacheHits() const { return cacheHits_; }
    int parseCount() const { return parseCount_; }

    static void ensureMemoryCommands(CommandCatalog *catalog);

signals:
    void firmwareChanged();
    void operationsChanged();
    void statusMessage(const QString &message);

private:
    bool explicitAddressMode_{false};
    FirmwareIdentity firmware_;
    QList<SymbolDescriptor> symbols_;
    QList<MemoryOperation> operations_;
    int cacheHits_{0};
    int parseCount_{0};
};

QString memoryOperationTypeText(MemoryOperationType type);

} // namespace vtc
