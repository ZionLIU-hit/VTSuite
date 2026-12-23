cmake_minimum_required(VERSION 3.21)
project(VTSuiteRuntime VERSION 0.6.2 LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
find_package(Qt6 6.8 REQUIRED COMPONENTS Core Gui Network Sql)
find_package(Qt6 REQUIRED COMPONENTS ZlibPrivate Test)
add_subdirectory(third_party/qt_sqlite_6_11_1)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "Static libdwarf" FORCE)
set(BUILD_DWARFDUMP OFF CACHE BOOL "No dwarf CLI" FORCE)
set(BUILD_DWARFEXAMPLE OFF CACHE BOOL "No dwarf examples" FORCE)
set(BUILD_DWARFGEN OFF CACHE BOOL "No dwarf generator" FORCE)
set(DO_TESTING OFF CACHE BOOL "No dependency tests" FORCE)
set(ENABLE_DECOMPRESSION OFF CACHE BOOL "Uncompressed DWARF, same as VTC" FORCE)
set(DWARF_SOURCE "${CMAKE_CURRENT_BINARY_DIR}/third_party/libdwarf-code-2.3.3")
if(NOT EXISTS "${DWARF_SOURCE}/CMakeLists.txt")
  file(MAKE_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/third_party")
  file(ARCHIVE_EXTRACT INPUT "${CMAKE_CURRENT_SOURCE_DIR}/third_party/libdwarf/libdwarf-code-v2.3.3.tar.gz" DESTINATION "${CMAKE_CURRENT_BINARY_DIR}/third_party")
endif()
add_subdirectory("${DWARF_SOURCE}" "${CMAKE_CURRENT_BINARY_DIR}/third_party/libdwarf-build" EXCLUDE_FROM_ALL)
add_library(vtsuite_tc_core STATIC
  tc/core/CommandCore.cpp tc/core/CommandValueStore.cpp
  tc/core/CommandDecoder.cpp tc/core/ProtocolService.cpp tc/core/ProtocolImport.cpp
  tc/core/BinaryResourceContext.cpp tc/core/BinSettingsStore.cpp tc/core/BinWorksetStore.cpp
  tc/core/ArtifactService.cpp tc/core/CommandSetService.cpp
  tc/memory/MemorySymbols.cpp tc/memory/DwarfParser.cpp
  tc/io/LegacyProtocolXmlImporter.cpp tc/io/BlockTemplateXmlImporter.cpp tc/io/ProtocolDocxExporter.cpp)
target_include_directories(vtsuite_tc_core PUBLIC tc)
qt_add_resources(vtsuite_tc_core protocol_templates
  PREFIX "/templates" BASE "${CMAKE_CURRENT_SOURCE_DIR}/tc/resources"
  FILES tc/resources/upstream_protocol_template.docx)
target_link_libraries(vtsuite_tc_core PUBLIC Qt6::Core Qt6::Network Qt6::Sql PRIVATE Qt6::ZlibPrivate libdwarf::dwarf-static)
add_library(vtsuite_tm_core STATIC
  tm/monitoring/MonitoringWorkspaceEventFeed.cpp tm/monitoring/MonitoringProfile.cpp tm/monitoring/MonitoringProfileCodec.cpp
  tm/monitoring/MonitoringProfileStore.cpp tm/monitoring/MonitoringRuntime.cpp
  tm/monitoring/MonitoringSessionManager.cpp tm/monitoring/MonitoringTemplateStore.cpp
  tm/testverdict/VerdictEngine.cpp tm/testverdict/TestingCriterion.cpp tm/testverdict/EvidenceStore.cpp
  tm/testverdict/TestAlarmManager.cpp tm/testverdict/TestSpecificationJsonCodec.cpp
  tm/core/TelemetryStore.cpp tm/formula/FormulaEngine.cpp
  tm/protocol/TelemetryProtocolModel.cpp tm/protocol/ProtocolJsonCodec.cpp
  tm/protocol/ProtocolImportDraft.cpp tm/protocol/XmlProtocolCodec.cpp
  tm/protocol/LegacyXmlProtocolImporter.cpp tm/protocol/LegacyFrameDecoder.cpp
  tm/protocol/ProtocolCondition.cpp tm/protocol/BitFieldCodec.cpp tm/protocol/HistoryQueryDecoder.cpp
  tm/datasource/UdpTelemetrySource.cpp tm/core/TelemetryManager.cpp
  tm/history/HistoryStore.cpp tm/history/simple/Observation.cpp
  tm/history/simple/ObservationRecorder.cpp tm/history/simple/SQLiteObservationStore.cpp
  tm/history/simple/ObservationBlockCodec.cpp tm/history/simple/StateTransitionIndex.cpp
  tm/history/simple/StateTransitionCore.cpp tm/history/simple/StateIndexCodec.cpp
  tm/history/HistoryStateChangeSearch.cpp
  tm/history/simple/SimpleHistory.cpp
  tm/history/simple/CompactObservationCodec.cpp tm/history/simple/CompactObservationData.cpp
  tm/history/simple/CompactPairedInput.cpp
  tm/history/simple/ObservationShards.cpp tm/history/simple/ShardArchive.cpp tm/history/simple/ShardRead.cpp
  tm/history/simple/RowObservationStore.cpp tm/history/simple/ObservationLodStore.cpp
  tm/history/simple/LodMaintenance.cpp tm/history/simple/ObservationReducer.cpp
  tm/history/HistoryCacheCoordinator.cpp tm/history/HistoryRecoveryPlan.cpp
  tm/history/HistoryTargetRecovery.cpp tm/history/PacketRouteIndex.cpp
  tm/history/HistoryTargetStateCache.cpp tm/history/simple/PlotReaderFacade.cpp
  tm/history/HistoryDecodePlan.cpp
  tm/history/simple/IndexedFacade.cpp
  tm/history/HistoryIndexedResult.cpp tm/history/HistoryIndexPreparation.cpp
  tm/history/HistoryRecordReader.cpp tm/history/HistoryCurrentProtocol.cpp
  tm/history/HistoryResult.cpp tm/history/simple/ReplayFacade.cpp
  tm/history/HistoryDiagnostics.cpp
  tm/history/simple/QueryFacade.cpp tm/history/HistoryQuery.cpp
  tm/plot/PlotSpec.cpp tm/plot/PlotDsl.cpp tm/plot/PlotDataSet.cpp)
target_include_directories(vtsuite_tm_core PUBLIC tm tm/core tm/protocol tm/formula)
target_link_libraries(vtsuite_tm_core PUBLIC Qt6::Core Qt6::Gui Qt6::Network Qt6::Sql)
target_compile_definitions(vtsuite_tm_core PRIVATE VTSUITE_RUNTIME_VERSION="${PROJECT_VERSION}")
add_library(vtsuite_runtime_core STATIC
  src/MonitoringService.cpp src/RecordingCleanup.cpp src/HistoryService.cpp src/TmService.cpp src/EventStore.cpp src/RpcServer.cpp src/RuntimeLog.cpp src/RequestGuard.cpp src/ResourceScope.cpp src/TcService.cpp src/TcCommands.cpp src/TcComposition.cpp src/TcBins.cpp src/TcBinEdits.cpp src/TcMemory.cpp src/TcSend.cpp
  history/HistoryPlotJson.cpp history/HistoryPairedPlotJson.cpp history/HistoryAlignedPairs.cpp
  history/HistoryPairedWire.cpp history/HistoryReplayService.cpp history/HistoryStatistics.cpp
  history/HistoryIntervals.cpp
  src/TestService.cpp testing/TestSpecifications.cpp testing/TestingRunner.cpp testing/TestRecords.cpp
)
target_include_directories(vtsuite_runtime_core PUBLIC src . tm tm/core tm/protocol tm/formula)
target_link_libraries(vtsuite_runtime_core PUBLIC Qt6::Core Qt6::Network Qt6::Sql vtsuite_tc_core vtsuite_tm_core)
target_compile_definitions(vtsuite_runtime_core PUBLIC VTSUITE_RUNTIME_VERSION="${PROJECT_VERSION}")
add_executable(vtsuite-runtime src/main.cpp)
target_link_libraries(vtsuite-runtime PRIVATE vtsuite_runtime_core)
add_dependencies(vtsuite-runtime vtm_qsqlite)
if(WIN32)
  target_link_libraries(vtsuite-runtime PRIVATE kernel32)
endif()
install(TARGETS vtsuite-runtime RUNTIME DESTINATION .)
enable_testing()
file(MAKE_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/../tests/fixtures")
configure_file(tests/fixtures/firmware_fixture.elf "${CMAKE_CURRENT_BINARY_DIR}/../tests/fixtures/firmware_fixture.elf" COPYONLY)
foreach(test IN ITEMS command_decoder block_template_import memory_symbols core_cancellation)
  add_executable(test_${test} tests/test_${test}.cpp)
  target_link_libraries(test_${test} PRIVATE vtsuite_tc_core Qt6::Test)
  add_test(NAME ${test} COMMAND test_${test})
endforeach()
target_link_libraries(test_memory_symbols PRIVATE libdwarf::dwarf-static)
add_executable(test_send_gate tests/test_send_gate.cpp)
target_link_libraries(test_send_gate PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME send_gate COMMAND test_send_gate)
add_executable(test_event_export tests/test_event_export.cpp)
target_link_libraries(test_event_export PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME event_export COMMAND test_event_export)
add_executable(test_command_presentation tests/test_command_presentation.cpp)
target_link_libraries(test_command_presentation PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME command_presentation COMMAND test_command_presentation)
add_executable(test_bin_catalog_scope tests/test_bin_catalog_scope.cpp)
target_link_libraries(test_bin_catalog_scope PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME bin_catalog_scope COMMAND test_bin_catalog_scope)
add_executable(test_ccsds_workflow tests/test_ccsds_workflow.cpp)
target_link_libraries(test_ccsds_workflow PRIVATE vtsuite_tc_core Qt6::Test)
add_test(NAME ccsds_workflow COMMAND test_ccsds_workflow)
add_executable(test_sparc_elf tests/test_sparc_elf.cpp)
target_link_libraries(test_sparc_elf PRIVATE vtsuite_runtime_core Qt6::Test)
target_link_libraries(test_sparc_elf PRIVATE libdwarf::dwarf-static)
add_test(NAME sparc_elf COMMAND test_sparc_elf)
add_executable(test_symbol_identity tests/test_symbol_identity.cpp)
target_link_libraries(test_symbol_identity PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME symbol_identity COMMAND test_symbol_identity)
add_executable(tc_oracle tests/tc_oracle.cpp)
target_link_libraries(tc_oracle PRIVATE vtsuite_tc_core)
# Optional test input only: builds the unchanged pinned VTC algorithms as a
# separate reference executable. It is never linked or shipped with Runtime.
set(VTSUITE_REFERENCE_VTC_ROOT "" CACHE PATH "Read-only pinned VTC snapshot for algorithm comparison")
if(VTSUITE_REFERENCE_VTC_ROOT)
  set(REFERENCE_FILES)
  foreach(file IN ITEMS core/CommandCore core/CommandValueStore core/CommandDecoder core/ProtocolService core/ProtocolImport core/BinaryResourceContext core/BinSettingsStore core/BinWorksetStore core/ArtifactService core/CommandSetService memory/MemorySymbols memory/DwarfParser io/LegacyProtocolXmlImporter io/BlockTemplateXmlImporter io/ProtocolDocxExporter)
    list(APPEND REFERENCE_FILES "${VTSUITE_REFERENCE_VTC_ROOT}/src/${file}.cpp")
  endforeach()
  file(MAKE_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/reference-generated")
  file(WRITE "${CMAKE_CURRENT_BINARY_DIR}/reference-generated/vtc_version.h" "#pragma once\n#define VTC_VERSION \"reference\"\n")
  add_library(vtc_reference_core STATIC ${REFERENCE_FILES})
  target_include_directories(vtc_reference_core PUBLIC "${VTSUITE_REFERENCE_VTC_ROOT}/src" PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/reference-generated")
  target_link_libraries(vtc_reference_core PUBLIC Qt6::Core Qt6::Network Qt6::Sql PRIVATE Qt6::ZlibPrivate libdwarf::dwarf-static)
  add_executable(vtc_reference_oracle tests/tc_oracle.cpp)
  target_link_libraries(vtc_reference_oracle PRIVATE vtc_reference_core)
endif()

add_executable(test_tm_core tests/test_tm_core.cpp)
target_link_libraries(test_tm_core PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME tm_core COMMAND test_tm_core)

add_executable(test_tm_identity_formula tests/test_tm_identity_formula.cpp)
target_link_libraries(test_tm_identity_formula PRIVATE vtsuite_tm_core Qt6::Test)
add_test(NAME tm_identity_formula COMMAND test_tm_identity_formula)

add_executable(test_tm_protocol_issue_query tests/test_tm_protocol_issue_query.cpp)
target_link_libraries(test_tm_protocol_issue_query PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME tm_protocol_issue_query COMMAND test_tm_protocol_issue_query)

add_executable(test_tm_rpc_scheduler tests/test_tm_rpc_scheduler.cpp)
target_link_libraries(test_tm_rpc_scheduler PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME tm_rpc_scheduler COMMAND test_tm_rpc_scheduler)

add_executable(test_tm_import_live tests/test_tm_import_live.cpp)
target_link_libraries(test_tm_import_live PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME tm_import_live COMMAND test_tm_import_live)
set_tests_properties(tm_import_live PROPERTIES TIMEOUT 180)

add_executable(test_tm_datagram_framing tests/test_tm_datagram_framing.cpp)
target_link_libraries(test_tm_datagram_framing PRIVATE vtsuite_tm_core Qt6::Test)
add_test(NAME tm_datagram_framing COMMAND test_tm_datagram_framing)

add_executable(test_route_safety tests/test_route_safety.cpp)
target_link_libraries(test_route_safety PRIVATE vtsuite_tm_core Qt6::Test)
add_test(NAME route_safety COMMAND test_route_safety)

foreach(test IN ITEMS monitoring_service monitoring_modes_counter monitoring_session_manager monitoring_event_archive)
  add_executable(test_${test} tests/test_${test}.cpp)
  target_link_libraries(test_${test} PRIVATE vtsuite_runtime_core Qt6::Test)
  add_test(NAME ${test} COMMAND test_${test})
endforeach()

if(WIN32)
  target_link_libraries(test_monitoring_event_archive PRIVATE psapi)
endif()

add_executable(test_tm_float32_padding tests/test_tm_float32_padding.cpp)
target_link_libraries(test_tm_float32_padding PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME tm_float32_padding COMMAND test_tm_float32_padding)

add_executable(test_history_service tests/test_history_service.cpp)
target_link_libraries(test_history_service PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME history_service COMMAND test_history_service)

add_executable(test_history_statistics tests/test_history_statistics.cpp)
target_link_libraries(test_history_statistics PRIVATE vtsuite_runtime_core Qt6::Test)
add_dependencies(test_history_statistics vtm_qsqlite)
add_test(NAME history_statistics COMMAND test_history_statistics)

add_executable(test_history_intervals tests/test_history_intervals.cpp)
target_link_libraries(test_history_intervals PRIVATE vtsuite_runtime_core Qt6::Test)
add_dependencies(test_history_intervals vtm_qsqlite)
add_test(NAME history_intervals COMMAND test_history_intervals)

add_executable(test_history_sqlite_core tests/test_history_sqlite_core.cpp)
target_link_libraries(test_history_sqlite_core PRIVATE vtsuite_runtime_core Qt6::Test)
add_dependencies(test_history_sqlite_core vtm_qsqlite)
add_test(NAME history_sqlite_core COMMAND test_history_sqlite_core)

add_executable(history_recording_fixture EXCLUDE_FROM_ALL tests/history_recording_fixture.cpp)
target_link_libraries(history_recording_fixture PRIVATE vtsuite_tm_core)
add_dependencies(history_recording_fixture vtm_qsqlite)

add_executable(history_xyz_fixture EXCLUDE_FROM_ALL tests/history_xyz_fixture.cpp)
target_link_libraries(history_xyz_fixture PRIVATE vtsuite_tm_core)
add_dependencies(history_xyz_fixture vtm_qsqlite)

foreach(target IN ITEMS history_xy_acceptance history_xyz_acceptance
    history_xy_same_ns_acceptance history_xy_async_fallback_acceptance)
  add_executable(${target} EXCLUDE_FROM_ALL tests/${target}.cpp)
  target_link_libraries(${target} PRIVATE vtsuite_runtime_core)
  add_dependencies(${target} vtm_qsqlite)
endforeach()

add_executable(test_test_records tests/test_test_records.cpp)
target_link_libraries(test_test_records PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME test_records COMMAND test_test_records)

add_executable(test_testing_runner tests/test_testing_runner.cpp)
target_link_libraries(test_testing_runner PRIVATE vtsuite_runtime_core Qt6::Test)
add_test(NAME testing_runner COMMAND test_testing_runner)

add_executable(test_command_review tests/test_command_review.cpp)
target_link_libraries(test_command_review PRIVATE vtsuite_runtime_core Qt6::Test)
add_dependencies(test_command_review vtm_qsqlite)
add_test(NAME command_review COMMAND test_command_review)
