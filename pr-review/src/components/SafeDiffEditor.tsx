import { useEffect, useRef } from "react";
import { DiffEditor, type DiffEditorProps } from "@monaco-editor/react";
import type { editor } from "monaco-editor";

/**
 * `DiffEditor` from @monaco-editor/react disposes the original and modified
 * text models *before* it disposes the diff editor widget on unmount. Recent
 * Monaco versions throw "TextModel got disposed before DiffEditorWidget model
 * got reset" when that happens. The error is thrown on every tab switch and
 * file change, and it can leave the new editor blank.
 *
 * This wrapper tells the library to keep the models, then disposes them
 * itself once the widget has been disposed.
 */
export default function SafeDiffEditor(props: Omit<DiffEditorProps, "keepCurrentOriginalModel" | "keepCurrentModifiedModel">) {
  const editorRef = useRef<editor.IStandaloneDiffEditor | null>(null);
  // Also remembered at mount: getModel() returns null once the widget is
  // disposed, which happens first if the library's cleanup runs before ours.
  const modelRef = useRef<editor.IDiffEditorModel | null>(null);
  const { onMount } = props;

  useEffect(() => {
    return () => {
      const model = editorRef.current?.getModel() ?? modelRef.current;
      editorRef.current = null;
      modelRef.current = null;
      if (!model) return;
      // Effect cleanup order between this component and the library's own
      // cleanup isn't guaranteed. Wait until the library has disposed the
      // widget before disposing the models.
      setTimeout(() => {
        model.original.dispose();
        model.modified.dispose();
      }, 0);
    };
  }, []);

  return (
    <DiffEditor
      {...props}
      keepCurrentOriginalModel
      keepCurrentModifiedModel
      onMount={(diffEditor, monaco) => {
        editorRef.current = diffEditor;
        modelRef.current = diffEditor.getModel();
        onMount?.(diffEditor, monaco);
      }}
    />
  );
}
