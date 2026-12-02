; VCPToolkit 精简 tags query (Node tree-sitter binding 兼容, 无 `.` 邻接锚 / 无 doc 捕获)
; 命名约定: @name.definition.<kind> / @name.reference.<kind> (与 Aider/grep_ast 对齐)

; --- 定义(def) ---
(class_declaration name: (_) @name.definition.class) @definition.class

(method_definition name: (property_identifier) @name.definition.method) @definition.method

(function_declaration name: (identifier) @name.definition.function) @definition.function
(generator_function_declaration name: (identifier) @name.definition.function) @definition.function
(function_expression name: (identifier) @name.definition.function) @definition.function
(lexical_declaration (variable_declarator name: (identifier) @name.definition.function value: [(arrow_function) (function_expression)])) @definition.function
(variable_declaration (variable_declarator name: (identifier) @name.definition.function value: [(arrow_function) (function_expression)])) @definition.function

(lexical_declaration (variable_declarator name: (identifier) @name.definition.constant value: [(number) (string)])) @definition.constant
(variable_declaration (variable_declarator name: (identifier) @name.definition.constant value: [(number) (string)])) @definition.constant

(export_statement value: (assignment_expression left: (identifier) @name.definition.constant)) @definition.constant

; --- 引用(ref), 用于引用计数 ---
(call_expression function: (identifier) @name.reference.call)
(call_expression function: (member_expression property: (property_identifier) @name.reference.call))
(new_expression constructor: (_) @name.reference.class)