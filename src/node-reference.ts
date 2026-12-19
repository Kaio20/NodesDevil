import { expressionOperations, type NodeKind } from "./node-graph";

export const nodeReferenceDetails: Partial<Record<NodeKind, string>> = {
  media: "In an existing graph with a **Media** node, select an available source in its picker and connect the output to **Output → Image**. Press **Run** to display the source.",
  texture: "Connect **Texture → Output** and press **Run** to see the test image. Choose a texture from the picker to replace it, then run again.",
  testCard: "Connect **Test Card → Rotate → Output** and set **Z** to `0.25` on **Rotate**. Press **Run** to see the chart turn by 90 degrees. A new **Texture** node starts with the same chart.",
  constant: `Choose **Float** for a number, **String** for text, or **Boolean** for an on/off value.

Set **Mode** to **Float** and **Value** to \`0.5\`. Connect it to **Opacity → Opacity** in **Uniform** mode to make the incoming image half as opaque.`,
  previousFrame: "Set **Frames Ago** to `1` and connect **Previous Frame → Scale → Opacity → Output**. Set **Uniform** scale to `0.95` and **Opacity** to `0.8`. Put a moving image on a second Output in front of this one. Press **Run** to see the shrinking trail.",
  colorRamp: "Connect **Texture → Color Ramp → Output**. Set the left stop to dark blue and the right stop to yellow, then press **Run**. Dark pixels take colors from the left of the ramp and bright pixels from the right. Leave **Image** empty to draw the ramp across the canvas.",
  numberPattern: "Enter `0.25 0.75` and connect the output to **Opacity → Opacity** in **Uniform** mode. Press **Run** to see the image alternate between quarter and three-quarter opacity in each cycle.",
  floatMemory: "Press **Run**, open the node preview, and enter `2` in **Input**. Press **Enter** to add it. Enter it again to see the total rise from `2` to `4`. Enter `0` in **Reset** and press **Enter** to clear the total.",
  keyButton: "Set **Key** to `Space` and connect the output to **Crossfade → Mix**. With both Crossfade inputs connected, press **Run** and hold Space to select B. Release it to return to A.",
  mixAB: "Connect a different **Color** node to each of **A** and **B**, connect **Crossfade → Output**, and set **Mix** to `0.5`. Press **Run** to see the two colors mixed in equal proportions. With numeric inputs `10` and `20`, the same setting gives `15`.",
  expression: [
    ...expressionOperations.map(({ label, help }) => `- **${label}**. ${help}`),
    "",
    "For `A = 0.2` and `B = 0.6`, **Minimum** gives `0.2` and **Maximum** gives `0.6`. Swapping A and B gives the same results.",
    "",
    "Connect a **Number Pattern** of `0.2 0.8` to **A** and set **B** to `0.6`. **Minimum** gives `0.2 0.6`, which caps the high step. **Maximum** gives `0.6 0.8`, which raises the low step. Connect the result to **Opacity → Opacity** in **Uniform** mode to see the difference.",
    "",
    "Both modes compare the current value of each signal. With a pixel field, they compare the inputs at each pixel. For example, **Minimum** of two masks keeps the lower opacity at each pixel.",
  ].join("\n"),
  rounding: "Connect a **Number Pattern** of `1.2 2.5 3.8` to **Value**. The output steps through `1 3 4`. Connect it to **Grid → Columns** to use whole numbers for the column count.",
  transform: "Connect **Texture → Transform → Output** with **Test Card** selected in Texture. Set **Position X** to `0.65`, **Rotate Z** to `0.125`, and **Scale Uniform** to `0.5`. Press **Run** to place a half-size card right of center and turn it by 45 degrees.",
  convert: `Compatible sockets convert automatically when connected. Add **Conversion** to choose a specific conversion such as **Image Alpha to Float**. Its bandage icon shows the conversion on the graph.

Give **Color** an alpha of \`0.25\` and connect it through **Image Alpha to Float** to **Opacity → Opacity** in **Uniform** mode. The converted mask has opacity \`0.25\` across the canvas.`,
  renderLayer: "Connect **Grid → Render Layer → Rotate → Output** with several images arranged in the grid. Set **Z** to `0.125` on **Rotate** and press **Run** to turn the whole grid together.",
  fontShape: "Connect **Text → Text Style → Font Shape → Output**. Choose **Anybody** in **Text Style** and set **Weight** to `800` and **Width** to `75` in **Font Shape** for heavier, narrower letters.",
  fontItalic: "Connect **Text → Text Style → Font Italic → Output** and choose **Shantell Sans** in **Text Style**. In **On/Off** mode, enable **Italic**. For a partial effect, choose **Blend** and set **Italic Blend** to `0.5`.",
  fontSlant: "Connect **Text → Text Style → Font Slant → Output**. Choose **Recursive** in **Text Style** and set **Angle (°)** to `-10` to lean the letters to the right.",
  fontHandwriting: "Connect **Text → Text Style → Font Handwriting → Output**. Choose **Shantell Sans** in **Text Style** and set **Bounce** to `80` to vary the letters' baseline.",
  fontLetterforms: "Connect **Text → Text Style → Font Letterforms → Output**. Choose **Recursive** in **Text Style** and set **Monospace** to `1` to give characters an equal width.",
  fontElements: "Connect **Text → Text Style → Font Elements → Output**. Choose **Handjet** in **Text Style** and try **Element Shape** values `2` and `8` to change the shape of the elements that form each letter.",
  variable: "Create a Float variable named `fade`. Add a **Set** node for `fade` and connect a Float **Constant** of `0.5` to **Set Value**. Connect **Get Value** on the same node to **Opacity → Opacity** in **Uniform** mode. Add a separate **Get** node for `fade` to read the value elsewhere in the graph.",
  createVariable: "Choose **Add Node → Variables → Create Variable**, enter `fade`, choose **Float**, and click **Create**. Enter a default directly in **Set Value** and use **Get Value** to feed **Opacity**. A Float signal connected to **Set Value** takes priority over the shared default.",
  output: "Connect **Color → Output** and press **Run**. For a foreground layer, use a second Output connected to **Text**, then set its **Layer order** to `1` so the text appears in front of the color.",
  junction: "Double-click a cable from **Color** to **Output** to add a junction. Move it to route the cable around other nodes, or drag an extra cable from its output to send the same color to a second input.",
  cableEnd: "Right-click a junction and choose **Delete junction and keep cable ends**. Drag a loose end onto a compatible socket to reconnect the remaining cable.",
};
