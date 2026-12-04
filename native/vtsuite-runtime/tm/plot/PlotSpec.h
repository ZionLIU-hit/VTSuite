#pragma once
#include <QColor>
#include <QHash>
#include <QJsonObject>
#include <QPen>
#include <QRectF>
#include <QStringList>
#include <QVector>
namespace VtmPlot {
enum class Type { Time, State, XY, XYZ };
enum class Style { Line, Stairs };
enum class LinePattern { Solid, Dash, DashDot, Dot };
enum class Axis { Left, Right };
struct AxisSpec { bool automatic=true;double minimum=0,maximum=1;QString label; };
struct SeriesSpec { QString telemetryId,label;QColor color;Style style=Style::Line;Axis axis=Axis::Left;bool visible=true;QString id,valueMode="decoded";double lineWidth=2.5;LinePattern linePattern=LinePattern::Solid; };
struct Trajectory3DSpec { QString xTelemetryId,yTelemetryId,zTelemetryId,label; QColor color; bool visible=true;QString id,xValueMode="decoded",yValueMode="decoded",zValueMode="decoded";double lineWidth=2.5; };
struct View3DSpec {
    double azimuth=45,elevation=28,zoom=1;
    QString projection="orthographic";
    // Pan is measured relative to the plot rectangle, independent of canvas DPI.
    double panX=0,panY=0;
    bool equalScale=false;
    bool showStart=true,showEnd=true;
    bool operator==(const View3DSpec&) const = default;
};
struct LegendSpec {
    // Presets are anchored to this panel's plot in Figure coordinates. Custom
    // geometry is normalized against the complete Figure rectangle.
    QString positionMode="preset"; // preset | custom
    QString sizeMode="auto"; // auto | manual; moving does not fix the size.
    QString preset="northeast"; // northeast | northwest | southeast | southwest | outside-right | outside-bottom
    QRectF figureRect;
    double axesRightReserveRatio=0; // Preserve an outside-right Axes reserve after free positioning.
    double axesBottomReserveRatio=0; // Preserve an outside-bottom Axes reserve after free positioning.
    int columns=0; // 0 selects columns from the available width.
};
struct PanelSpec {QString title,xTelemetryId;Type type=Type::Time;QVector<SeriesSpec> series;AxisSpec xAxis,leftAxis,rightAxis;bool grid=true,legend=true;qint64 toleranceNs=0;AxisSpec zAxis;QVector<Trajectory3DSpec> trajectories3d;View3DSpec view3d;QString id,xValueMode="decoded";LegendSpec legendSpec;};
struct PlotSpec {QString title;int rows=1,columns=1;QVector<PanelSpec> panels;int windowSeconds=600;};
QStringList telemetryIds(const PlotSpec&);
QJsonObject toJson(const PlotSpec&);
bool fromJson(const QJsonObject&,PlotSpec*,QString* error);
bool validate(const PlotSpec&,QString* error);
void ensureIdentities(PlotSpec*);
PlotSpec preset(Type type,const QStringList& ids,int rows=1,int columns=1);
QString titleFor(const PlotSpec&,const QHash<QString,QString>& names);
QColor defaultSeriesColor(int index);
Qt::PenStyle qtPenStyle(LinePattern pattern);
QString linePatternName(LinePattern pattern);
bool linePatternFromName(const QString& name,LinePattern* pattern);
bool resizeLayoutPreservingSeries(PlotSpec*,int rows,int columns,QString* error=nullptr);
}
