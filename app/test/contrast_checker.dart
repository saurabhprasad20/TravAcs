import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';

/// Lists every visible text or icon below the WCAG AA contrast minimum.
///
/// Flutter's own `textContrastGuideline` silently skips text whose semantics
/// label differs from what is drawn (tabs, merged cards), so it can't see most
/// of a screen that is labelled well. This compares each paragraph's colour
/// with the pixels actually painted behind it. Disabled controls are exempt.
Future<List<String>> lowContrastText(WidgetTester tester) async {
  final view = tester.binding.renderViews.first;
  final layer = view.debugLayer! as OffsetLayer;
  final (width, height, bytes) =
      (await tester.binding.runAsync(() async {
        final image = await layer.toImage(view.paintBounds);
        final data = await image.toByteData();
        final result = (image.width, image.height, data!);
        image.dispose();
        return result;
      }))!;

  final problems = <String>[];
  for (final element in find.byType(RichText).hitTestable().evaluate()) {
    if (_isDisabled(element)) continue;
    final paragraph = element.renderObject! as RenderParagraph;
    final span = paragraph.text;
    final text = span.toPlainText();
    final style = span.style;
    final color = style?.color;
    if (text.trim().isEmpty || color == null) continue;

    final rect = MatrixUtils.transformRect(
      paragraph.getTransformTo(null),
      Offset.zero & paragraph.size,
    ).inflate(3).intersect(Offset.zero & Size(width + 0.0, height + 0.0));
    final counts = <int, int>{};
    for (var y = rect.top.ceil(); y < rect.bottom.floor(); y++) {
      for (var x = rect.left.ceil(); x < rect.right.floor(); x++) {
        final rgba = bytes.getUint32((y * width + x) * 4);
        counts[rgba] = (counts[rgba] ?? 0) + 1;
      }
    }
    // The background is the commonest colour that isn't the text itself. Text
    // that matches its background leaves nothing else, so it compares as 1:1.
    final own = Color.alphaBlend(color, Colors.white).toARGB32() & 0xFFFFFF;
    final ranked =
        counts.entries.toList()..sort((a, b) => b.value.compareTo(a.value));
    final total = counts.values.fold(0, (a, b) => a + b);
    final background =
        ranked
            .where((e) => !_near(e.key >> 8, own) && e.value > total * 0.02)
            .map((e) => Color(0xFF000000 | (e.key >> 8)))
            .firstOrNull;
    final ratio =
        background == null
            ? 1.0
            : _ratio(Color.alphaBlend(color, background), background);

    final size = style!.fontSize ?? 14;
    final bold = (style.fontWeight ?? FontWeight.w400).index >= 6;
    final isIcon = style.fontFamily?.contains('MaterialIcons') ?? false;
    final minimum = isIcon || size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
    if (ratio < minimum) {
      problems.add(
        '${isIcon ? 'icon' : '"$text"'} is ${ratio.toStringAsFixed(2)}:1, '
        'needs $minimum:1',
      );
    }
  }
  return problems;
}

bool _near(int a, int b) =>
    [16, 8, 0].every((s) => (((a >> s) & 255) - ((b >> s) & 255)).abs() <= 2);

double _ratio(ui.Color a, ui.Color b) {
  final (x, y) = (a.computeLuminance(), b.computeLuminance());
  return x > y ? (x + 0.05) / (y + 0.05) : (y + 0.05) / (x + 0.05);
}

bool _isDisabled(Element element) {
  var disabled = false;
  element.visitAncestorElements((a) {
    final w = a.widget;
    if (w is ButtonStyleButton) disabled = !w.enabled;
    if (w is InputDecorator && !w.decoration.enabled) disabled = true;
    return !disabled && w is! Scaffold;
  });
  return disabled;
}
