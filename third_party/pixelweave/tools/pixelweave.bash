_pixelweave_complete() {
    local words
    if [[ $COMP_CWORD == 1 ]]; then
        words='convert import migrate mask guide authorize show history observe edit audit deliver-bundle render serve undo redo branch checkout restore pack unpack gc direct --help --version'
    elif [[ $COMP_CWORD == 2 && ${COMP_WORDS[1]} == direct ]]; then
        words='import migrate mask guide authorize show history observe audit deliver-bundle undo redo branch checkout restore pack unpack gc'
    else
        case ${COMP_WORDS[COMP_CWORD-1]} in
            --protocol) words='mcp direct-edit rpc' ;;
            --mode) words='spans exact trace gradient' ;;
            --order) words='color bands' ;;
            --precision) words='srgb8-exact srgb8-derived native' ;;
            --privacy) words='clean redacted' ;;
            --format) words='svg svgz png' ;;
            *)
                case ${COMP_WORDS[1]} in
                    convert) words='--mode --order --fast --jobs --verbose --tolerance --tile --colors --simplify --force -o' ;;
                    edit) words='--root --deliver --output --deliver-dir --compress --preview-dir --host-policy-auto --max-bytes' ;;
                    deliver-bundle) words='--project --output --revision --compress --order' ;;
                    render) words='--force' ;;
                    audit) words='--project --reference --format --precision --privacy --revision' ;;
                    serve) words='--stdio --root --protocol --host-policy-auto' ;;
                    *) return 0 ;;
                esac
                ;;
        esac
    fi
    local match
    COMPREPLY=()
    while IFS= read -r match; do
        COMPREPLY+=("$match")
    done < <(compgen -W "$words" -- "${COMP_WORDS[COMP_CWORD]}")
}
complete -o default -F _pixelweave_complete pixelweave
